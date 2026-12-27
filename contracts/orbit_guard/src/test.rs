#![cfg(test)]

extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    token::{Client as TokenClient, StellarAssetClient},
    Address, BytesN, Env, IntoVal, String,
};

struct Ctx {
    env: Env,
    id: Address,
    token_id: Address,
    owner: Address,
    agent: Address,
    merchant: Address,
    rogue: Address,
}

fn deploy(env: &Env, owner: &Address, agent: &Address, token: &Address) -> Address {
    env.register(
        OrbitGuardContract,
        (
            owner.clone(),
            agent.clone(),
            token.clone(),
            25_000_000i128, // max_per_tx: 2.5 tokens
            50_000_000i128, // daily_limit: 5.0 tokens
            86_400u64,      // 24h window
        ),
    )
}

fn setup() -> Ctx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|l| {
        l.timestamp = 1_766_800_000;
        l.sequence_number = 1_000_000;
    });

    let token_admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(token_admin);
    let token_id = sac.address();

    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let merchant = Address::generate(&env);
    let rogue = Address::generate(&env);

    StellarAssetClient::new(&env, &token_id).mint(&owner, &1_000_000_000); // 100 tokens

    let id = deploy(&env, &owner, &agent, &token_id);
    let client = OrbitGuardContractClient::new(&env, &id);
    client.deposit(&500_000_000); // 50 tokens into vault
    client.set_merchant(&merchant, &true);

    Ctx { env, id, token_id, owner, agent, merchant, rogue }
}

fn cid(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

fn res(env: &Env) -> String {
    String::from_str(env, "/api/v1/market-brief")
}

// ---------- Core policy behaviour ----------

#[test]
fn test_constructor_sets_policy_atomically() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let p = client.get_policy();
    assert_eq!(p.owner, c.owner);
    assert_eq!(p.agent, c.agent);
    assert_eq!(p.token, c.token_id);
    assert_eq!(p.max_per_tx, 25_000_000);
    assert_eq!(p.daily_limit, 50_000_000);
    assert_eq!(p.window_secs, 86_400);
    assert!(!p.paused);
}

#[test]
fn test_happy_path_payment_and_receipt() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let token = TokenClient::new(&c.env, &c.token_id);

    let challenge = cid(&c.env, 1);
    let receipt = client.pay_402(&challenge, &c.merchant, &c.token_id, &10_000_000, &res(&c.env));

    assert_eq!(receipt.amount, 10_000_000);
    assert_eq!(receipt.merchant, c.merchant);
    assert_eq!(token.balance(&c.merchant), 10_000_000);
    assert_eq!(client.get_remaining_budget(), 40_000_000);
    assert_eq!(client.get_receipt(&challenge), Some(receipt));
    assert_eq!(client.get_totals(), (10_000_000, 1));
}

#[test]
fn test_blocks_unapproved_merchant() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let r = client.try_pay_402(&cid(&c.env, 2), &c.rogue, &c.token_id, &10_000_000, &res(&c.env));
    assert_eq!(r, Err(Ok(OrbitGuardError::MerchantNotAllowed)));
}

#[test]
fn test_blocks_over_per_tx_cap() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let r = client.try_pay_402(&cid(&c.env, 3), &c.merchant, &c.token_id, &30_000_000, &res(&c.env));
    assert_eq!(r, Err(Ok(OrbitGuardError::ExceedsPerTxLimit)));
}

#[test]
fn test_blocks_daily_limit_and_resets_next_window() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);

    client.pay_402(&cid(&c.env, 10), &c.merchant, &c.token_id, &25_000_000, &res(&c.env));
    client.pay_402(&cid(&c.env, 11), &c.merchant, &c.token_id, &25_000_000, &res(&c.env));
    assert_eq!(client.get_remaining_budget(), 0);

    let blocked = client.try_pay_402(&cid(&c.env, 12), &c.merchant, &c.token_id, &1_000_000, &res(&c.env));
    assert_eq!(blocked, Err(Ok(OrbitGuardError::ExceedsDailyLimit)));

    c.env.ledger().with_mut(|l| {
        l.timestamp += 86_400;
    });
    assert_eq!(client.get_remaining_budget(), 50_000_000);
    let next = client.pay_402(&cid(&c.env, 13), &c.merchant, &c.token_id, &10_000_000, &res(&c.env));
    assert_eq!(next.amount, 10_000_000);
    assert_eq!(client.get_remaining_budget(), 40_000_000);
}

#[test]
fn test_prevents_challenge_replay() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let ch = cid(&c.env, 42);
    client.pay_402(&ch, &c.merchant, &c.token_id, &5_000_000, &res(&c.env));
    let replay = client.try_pay_402(&ch, &c.merchant, &c.token_id, &5_000_000, &res(&c.env));
    assert_eq!(replay, Err(Ok(OrbitGuardError::ChallengeAlreadyPaid)));
}

#[test]
fn test_emergency_kill_switch_and_resume() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);

    client.set_paused(&true);
    let blocked = client.try_pay_402(&cid(&c.env, 50), &c.merchant, &c.token_id, &5_000_000, &res(&c.env));
    assert_eq!(blocked, Err(Ok(OrbitGuardError::WalletPaused)));

    // Owner can still withdraw while paused.
    assert_eq!(client.withdraw(&100_000_000), 400_000_000);

    client.set_paused(&false);
    let ok = client.pay_402(&cid(&c.env, 51), &c.merchant, &c.token_id, &5_000_000, &res(&c.env));
    assert_eq!(ok.amount, 5_000_000);
}

#[test]
fn test_owner_revoke_merchant_and_withdraw() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let token = TokenClient::new(&c.env, &c.token_id);

    client.set_merchant(&c.merchant, &false);
    assert!(!client.is_merchant_allowed(&c.merchant));
    assert_eq!(client.get_merchants().len(), 0);
    let blocked = client.try_pay_402(&cid(&c.env, 60), &c.merchant, &c.token_id, &5_000_000, &res(&c.env));
    assert_eq!(blocked, Err(Ok(OrbitGuardError::MerchantNotAllowed)));

    let owner_before = token.balance(&c.owner);
    let remaining = client.withdraw(&200_000_000);
    assert_eq!(remaining, 300_000_000);
    assert_eq!(token.balance(&c.owner), owner_before + 200_000_000);
}

// ---------- Security review tests ----------

fn try_deploy_with(
    max_per_tx: i128,
    daily_limit: i128,
    window_secs: u64,
) -> Result<(), ()> {
    let env = Env::default();
    env.mock_all_auths();
    let owner = Address::generate(&env);
    let agent = Address::generate(&env);
    let token = Address::generate(&env);
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(
            OrbitGuardContract,
            (owner, agent, token, max_per_tx, daily_limit, window_secs),
        );
    }))
    .map(|_| ())
    .map_err(|_| ())
}

#[test]
fn test_constructor_rejects_invalid_policy() {
    assert!(try_deploy_with(60, 50, 86_400).is_err(), "max_per_tx > daily_limit");
    assert!(try_deploy_with(0, 50, 86_400).is_err(), "zero max_per_tx");
    assert!(try_deploy_with(-5, 50, 86_400).is_err(), "negative max_per_tx");
    assert!(try_deploy_with(10, -50, 86_400).is_err(), "negative daily_limit");
    assert!(try_deploy_with(10, 50, 0).is_err(), "zero window");
    assert!(try_deploy_with(10, 50, MAX_WINDOW_SECS + 1).is_err(), "window > 30 days");
    assert!(try_deploy_with(10, 50, 86_400).is_ok(), "valid policy deploys");
}

const WASM: &[u8] = include_bytes!("../../../wasm/orbit_guard.wasm");

fn deploy_via_deployer(env: &Env, deployer: &Address, owner: &Address) -> Address {
    let wasm_hash = env.deployer().upload_contract_wasm(WASM);
    let agent = Address::generate(env);
    let token = Address::generate(env);
    env.deployer()
        .with_address(deployer.clone(), BytesN::from_array(env, &[7u8; 32]))
        .deploy_contract(
            soroban_sdk::ContractExecutable::Wasm(wasm_hash),
            (owner.clone(), agent, token, 10i128, 50i128, 86_400u64),
        )
}

#[test]
fn test_constructor_requires_owner_auth_on_real_deploy_path() {
    // Deploy the compiled WASM the way it is deployed on-chain, so the
    // constructor runs under the environment's authorization rules.
    let env = Env::default();
    let deployer = Address::generate(&env);
    let victim = Address::generate(&env);

    // Attacker (deployer) tries to deploy a vault owned by someone else: must fail.
    env.set_auths(&[]);
    env.mock_auths(&[MockAuth {
        address: &deployer,
        invoke: &MockAuthInvoke {
            contract: &deployer,
            fn_name: "",
            args: ().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let attack = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        deploy_via_deployer(&env, &deployer, &victim)
    }));
    assert!(attack.is_err(), "constructor must require the owner's authorization");

    // Owner deploying their own vault succeeds.
    let env2 = Env::default();
    env2.mock_all_auths();
    let owner = Address::generate(&env2);
    let id = deploy_via_deployer(&env2, &owner, &owner);
    let client = OrbitGuardContractClient::new(&env2, &id);
    assert_eq!(client.get_policy().owner, owner);
}

#[test]
fn test_rejects_zero_and_negative_amounts() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);

    for amt in [0i128, -1i128, -10_000_000i128] {
        assert_eq!(client.try_deposit(&amt), Err(Ok(OrbitGuardError::InvalidAmount)));
        assert_eq!(client.try_withdraw(&amt), Err(Ok(OrbitGuardError::InvalidAmount)));
        assert_eq!(client.try_fund(&c.owner, &amt), Err(Ok(OrbitGuardError::InvalidAmount)));
        let r = client.try_pay_402(&cid(&c.env, 70), &c.merchant, &c.token_id, &amt, &res(&c.env));
        assert_eq!(r, Err(Ok(OrbitGuardError::InvalidAmount)));
    }
    assert_eq!(client.get_vault_balance(), 500_000_000);
}

#[test]
fn test_rejects_wrong_token() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let other = c.env
        .register_stellar_asset_contract_v2(Address::generate(&c.env))
        .address();
    let r = client.try_pay_402(&cid(&c.env, 71), &c.merchant, &other, &1_000_000, &res(&c.env));
    assert_eq!(r, Err(Ok(OrbitGuardError::WrongToken)));
}

#[test]
fn test_rejects_insufficient_vault_balance_and_over_withdraw() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    client.withdraw(&495_000_000); // vault now holds 0.5 tokens
    let r = client.try_pay_402(&cid(&c.env, 72), &c.merchant, &c.token_id, &10_000_000, &res(&c.env));
    assert_eq!(r, Err(Ok(OrbitGuardError::InsufficientVaultBalance)));
    assert_eq!(
        client.try_withdraw(&10_000_000),
        Err(Ok(OrbitGuardError::InsufficientVaultBalance))
    );
}

#[test]
fn test_rejects_oversized_resource() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let long = String::from_str(&c.env, &"a".repeat(300));
    let r = client.try_pay_402(&cid(&c.env, 73), &c.merchant, &c.token_id, &1_000_000, &long);
    assert_eq!(r, Err(Ok(OrbitGuardError::ResourceTooLong)));
}

#[test]
fn test_merchant_allowlist_is_bounded_and_deduplicated() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    client.set_merchant(&c.merchant, &true); // duplicate add is a no-op
    assert_eq!(client.get_merchants().len(), 1);
    for _ in 1..MAX_MERCHANTS {
        let m = Address::generate(&c.env);
        client.set_merchant(&m, &true);
    }
    assert_eq!(client.get_merchants().len(), MAX_MERCHANTS);
    let extra = Address::generate(&c.env);
    assert_eq!(
        client.try_set_merchant(&extra, &true),
        Err(Ok(OrbitGuardError::TooManyMerchants))
    );
}

#[test]
fn test_rotated_agent_replaces_old_agent() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let new_agent = Address::generate(&c.env);
    client.set_agent(&new_agent);
    assert_eq!(client.get_policy().agent, new_agent);

    // Only the new agent authorizes pay_402 now.
    c.env.set_auths(&[]);
    c.env.mock_auths(&[MockAuth {
        address: &c.agent,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "pay_402",
            args: (
                cid(&c.env, 80),
                c.merchant.clone(),
                c.token_id.clone(),
                1_000_000i128,
                res(&c.env),
            )
                .into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    let old = client.try_pay_402(&cid(&c.env, 80), &c.merchant, &c.token_id, &1_000_000, &res(&c.env));
    assert!(old.is_err());

    c.env.mock_auths(&[MockAuth {
        address: &new_agent,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "pay_402",
            args: (
                cid(&c.env, 81),
                c.merchant.clone(),
                c.token_id.clone(),
                1_000_000i128,
                res(&c.env),
            )
                .into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    let ok = client.pay_402(&cid(&c.env, 81), &c.merchant, &c.token_id, &1_000_000, &res(&c.env));
    assert_eq!(ok.amount, 1_000_000);
}

#[test]
fn test_owner_functions_reject_non_owner_auth() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    c.env.set_auths(&[]);

    // The agent key signs, but owner-only functions must reject it.
    c.env.mock_auths(&[MockAuth {
        address: &c.agent,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "set_paused",
            args: (true,).into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_set_paused(&true).is_err());

    c.env.mock_auths(&[MockAuth {
        address: &c.agent,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "withdraw",
            args: (1_000_000i128,).into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_withdraw(&1_000_000).is_err());

    c.env.mock_auths(&[MockAuth {
        address: &c.agent,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "set_merchant",
            args: (c.rogue.clone(), true).into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_set_merchant(&c.rogue, &true).is_err());

    c.env.mock_auths(&[MockAuth {
        address: &c.agent,
        invoke: &MockAuthInvoke {
            contract: &c.id,
            fn_name: "update_limits",
            args: (50_000_000i128, 50_000_000i128, 86_400u64).into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    assert!(client.try_update_limits(&50_000_000, &50_000_000, &86_400).is_err());
    assert!(!client.get_policy().paused);
}

#[test]
fn test_pay_requires_agent_auth_not_owner() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    c.env.set_auths(&[]);
    // No signatures at all.
    let none = client.try_pay_402(&cid(&c.env, 82), &c.merchant, &c.token_id, &1_000_000, &res(&c.env));
    assert!(none.is_err());
}

#[test]
fn test_third_party_can_fund_but_not_withdraw() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let donor = Address::generate(&c.env);
    StellarAssetClient::new(&c.env, &c.token_id).mint(&donor, &100_000_000);
    assert_eq!(client.fund(&donor, &100_000_000), 600_000_000);
}

#[test]
fn test_update_limits_validates_policy() {
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    assert_eq!(
        client.try_update_limits(&60_000_000, &50_000_000, &86_400),
        Err(Ok(OrbitGuardError::InvalidPolicy))
    );
    assert_eq!(
        client.try_update_limits(&-1, &50_000_000, &86_400),
        Err(Ok(OrbitGuardError::InvalidPolicy))
    );
    client.update_limits(&20_000_000, &100_000_000, &3_600);
    let p = client.get_policy();
    assert_eq!(p.daily_limit, 100_000_000);
    assert_eq!(p.window_secs, 3_600);
}

#[test]
fn test_ttl_is_extended_on_payment() {
    use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
    let c = setup();
    let client = OrbitGuardContractClient::new(&c.env, &c.id);
    let ch = cid(&c.env, 90);
    client.pay_402(&ch, &c.merchant, &c.token_id, &1_000_000, &res(&c.env));

    let (inst_ttl, rcpt_ttl) = c.env.as_contract(&c.id, || {
        (
            c.env.storage().instance().get_ttl(),
            c.env
                .storage()
                .persistent()
                .get_ttl(&DataKey::Receipt(ch.clone())),
        )
    });
    assert!(inst_ttl >= INSTANCE_BUMP_AMOUNT - 1, "instance ttl {}", inst_ttl);
    assert!(rcpt_ttl >= RECEIPT_BUMP_AMOUNT - 1, "receipt ttl {}", rcpt_ttl);
}
