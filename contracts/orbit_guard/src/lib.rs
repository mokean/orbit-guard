#![no_std]

//! OrbitGuard: a policy-enforced Soroban vault for AI-agent HTTP 402 payments.
//!
//! The owner deploys the vault with its policy in the constructor (deployment and
//! initialization are atomic, so nobody can front-run setup), funds it, and
//! allowlists merchants. A delegated agent key can then pay merchants, but only
//! within the per-transaction cap, the rolling window budget, the merchant
//! allowlist, and while the vault is not paused. Every payment writes a receipt
//! keyed by the HTTP 402 challenge id, so a challenge can never be paid twice.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, BytesN, Env, String, Vec,
};

/// Ledgers are ~5s on Protocol 30, so 17,280 ledgers is about one day.
const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_LIFETIME_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const INSTANCE_BUMP_AMOUNT: u32 = 30 * DAY_IN_LEDGERS;
const RECEIPT_LIFETIME_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const RECEIPT_BUMP_AMOUNT: u32 = 120 * DAY_IN_LEDGERS;

/// Upper bound on the budget window (30 days) so window math stays sane.
pub const MAX_WINDOW_SECS: u64 = 30 * 86_400;
/// Upper bound on the resource path stored in each receipt.
pub const MAX_RESOURCE_LEN: u32 = 256;
/// Upper bound on allowlisted merchants (keeps instance storage bounded).
pub const MAX_MERCHANTS: u32 = 64;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum OrbitGuardError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidAmount = 3,
    InvalidPolicy = 4,
    WalletPaused = 5,
    MerchantNotAllowed = 6,
    ExceedsPerTxLimit = 7,
    ExceedsDailyLimit = 8,
    ChallengeAlreadyPaid = 9,
    InsufficientVaultBalance = 10,
    WrongToken = 11,
    ResourceTooLong = 12,
    TooManyMerchants = 13,
    Overflow = 14,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub window_secs: u64,
    pub paused: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SpendWindow {
    pub window_id: u64,
    pub spent: i128,
    pub tx_count: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentReceipt {
    pub challenge_id: BytesN<32>,
    pub merchant: Address,
    pub token: Address,
    pub amount: i128,
    pub paid_at: u64,
    pub resource: String,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Policy,
    SpendWindow,
    Merchant(Address),
    MerchantList,
    Receipt(BytesN<32>),
    TotalSpent,
    TotalTxCount,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    #[topic]
    pub owner: Address,
    pub agent: Address,
    pub token: Address,
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub window_secs: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyUpdated {
    pub max_per_tx: i128,
    pub daily_limit: i128,
    pub window_secs: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AgentChanged {
    #[topic]
    pub agent: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MerchantChanged {
    #[topic]
    pub merchant: Address,
    pub allowed: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseChanged {
    pub paused: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultFunded {
    #[topic]
    pub from: Address,
    pub amount: i128,
    pub balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultWithdrawn {
    pub amount: i128,
    pub balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PaymentExecuted {
    #[topic]
    pub challenge_id: BytesN<32>,
    #[topic]
    pub merchant: Address,
    pub amount: i128,
    pub window_spent: i128,
    pub paid_at: u64,
    pub resource: String,
}

#[contract]
pub struct OrbitGuardContract;

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_LIFETIME_THRESHOLD, INSTANCE_BUMP_AMOUNT);
}

fn load_policy(env: &Env) -> Result<Policy, OrbitGuardError> {
    let policy: Policy = env
        .storage()
        .instance()
        .get(&DataKey::Policy)
        .ok_or(OrbitGuardError::NotInitialized)?;
    // Keep the vault alive whenever it is touched, including read-only calls.
    bump_instance(env);
    Ok(policy)
}

fn validate_policy(
    max_per_tx: i128,
    daily_limit: i128,
    window_secs: u64,
) -> Result<(), OrbitGuardError> {
    if max_per_tx <= 0
        || daily_limit <= 0
        || max_per_tx > daily_limit
        || window_secs == 0
        || window_secs > MAX_WINDOW_SECS
    {
        return Err(OrbitGuardError::InvalidPolicy);
    }
    Ok(())
}

fn current_window_id(env: &Env, window_secs: u64) -> u64 {
    env.ledger().timestamp() / window_secs
}

fn load_active_window(env: &Env, window_secs: u64) -> SpendWindow {
    let wid = current_window_id(env, window_secs);
    match env
        .storage()
        .instance()
        .get::<_, SpendWindow>(&DataKey::SpendWindow)
    {
        Some(w) if w.window_id == wid => w,
        _ => SpendWindow {
            window_id: wid,
            spent: 0,
            tx_count: 0,
        },
    }
}

fn merchant_allowed(env: &Env, merchant: &Address) -> bool {
    env.storage()
        .instance()
        .get::<_, bool>(&DataKey::Merchant(merchant.clone()))
        .unwrap_or(false)
}

#[contractimpl]
impl OrbitGuardContract {
    /// Runs atomically as part of deployment. There is no separate initialize
    /// function, so no third party can seize an uninitialized vault.
    pub fn __constructor(
        env: Env,
        owner: Address,
        agent: Address,
        token: Address,
        max_per_tx: i128,
        daily_limit: i128,
        window_secs: u64,
    ) {
        if env.storage().instance().has(&DataKey::Policy) {
            panic_with_error!(&env, OrbitGuardError::AlreadyInitialized);
        }
        owner.require_auth();

        if validate_policy(max_per_tx, daily_limit, window_secs).is_err() {
            panic_with_error!(&env, OrbitGuardError::InvalidPolicy);
        }

        let policy = Policy {
            owner: owner.clone(),
            agent: agent.clone(),
            token: token.clone(),
            max_per_tx,
            daily_limit,
            window_secs,
            paused: false,
        };

        env.storage().instance().set(&DataKey::Policy, &policy);
        env.storage().instance().set(
            &DataKey::SpendWindow,
            &SpendWindow {
                window_id: current_window_id(&env, window_secs),
                spent: 0,
                tx_count: 0,
            },
        );
        env.storage()
            .instance()
            .set(&DataKey::MerchantList, &Vec::<Address>::new(&env));
        env.storage().instance().set(&DataKey::TotalSpent, &0i128);
        env.storage().instance().set(&DataKey::TotalTxCount, &0u32);
        bump_instance(&env);

        Initialized {
            owner,
            agent,
            token,
            max_per_tx,
            daily_limit,
            window_secs,
        }
        .publish(&env);
    }

    /// Owner deposits SEP-41 tokens into the OrbitGuard vault.
    pub fn deposit(env: Env, amount: i128) -> Result<i128, OrbitGuardError> {
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }
        let policy = load_policy(&env)?;
        policy.owner.require_auth();

        let token_client = token::Client::new(&env, &policy.token);
        let contract_addr = env.current_contract_address();
        token_client.transfer(&policy.owner, &contract_addr, &amount);
        let balance = token_client.balance(&contract_addr);
        bump_instance(&env);

        VaultFunded {
            from: policy.owner,
            amount,
            balance,
        }
        .publish(&env);

        Ok(balance)
    }

    /// Anyone may top up the vault from their own balance (e.g. a treasury bot).
    /// Funds can only ever leave to the owner (withdraw) or allowlisted merchants (pay_402).
    pub fn fund(env: Env, from: Address, amount: i128) -> Result<i128, OrbitGuardError> {
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }
        let policy = load_policy(&env)?;
        from.require_auth();

        let token_client = token::Client::new(&env, &policy.token);
        let contract_addr = env.current_contract_address();
        token_client.transfer(&from, &contract_addr, &amount);
        let balance = token_client.balance(&contract_addr);
        bump_instance(&env);

        VaultFunded {
            from,
            amount,
            balance,
        }
        .publish(&env);

        Ok(balance)
    }

    /// Owner withdraws SEP-41 tokens back out of the vault. Allowed while paused.
    pub fn withdraw(env: Env, amount: i128) -> Result<i128, OrbitGuardError> {
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }
        let policy = load_policy(&env)?;
        policy.owner.require_auth();

        let token_client = token::Client::new(&env, &policy.token);
        let contract_addr = env.current_contract_address();
        let bal = token_client.balance(&contract_addr);
        if bal < amount {
            return Err(OrbitGuardError::InsufficientVaultBalance);
        }
        token_client.transfer(&contract_addr, &policy.owner, &amount);
        let balance = bal - amount;
        bump_instance(&env);

        VaultWithdrawn { amount, balance }.publish(&env);

        Ok(balance)
    }

    /// Owner updates spending limits.
    pub fn update_limits(
        env: Env,
        max_per_tx: i128,
        daily_limit: i128,
        window_secs: u64,
    ) -> Result<(), OrbitGuardError> {
        let mut policy = load_policy(&env)?;
        policy.owner.require_auth();
        validate_policy(max_per_tx, daily_limit, window_secs)?;

        policy.max_per_tx = max_per_tx;
        policy.daily_limit = daily_limit;
        policy.window_secs = window_secs;
        env.storage().instance().set(&DataKey::Policy, &policy);
        bump_instance(&env);

        PolicyUpdated {
            max_per_tx,
            daily_limit,
            window_secs,
        }
        .publish(&env);

        Ok(())
    }

    /// Owner rotates the delegated agent signer (e.g. after a suspected key leak).
    pub fn set_agent(env: Env, new_agent: Address) -> Result<(), OrbitGuardError> {
        let mut policy = load_policy(&env)?;
        policy.owner.require_auth();
        policy.agent = new_agent.clone();
        env.storage().instance().set(&DataKey::Policy, &policy);
        bump_instance(&env);
        AgentChanged { agent: new_agent }.publish(&env);
        Ok(())
    }

    /// Owner approves or revokes a merchant address on the allowlist.
    pub fn set_merchant(env: Env, merchant: Address, allowed: bool) -> Result<(), OrbitGuardError> {
        let policy = load_policy(&env)?;
        policy.owner.require_auth();

        let key = DataKey::Merchant(merchant.clone());
        let mut list: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::MerchantList)
            .unwrap_or_else(|| Vec::new(&env));

        if allowed {
            if !merchant_allowed(&env, &merchant) {
                if list.len() >= MAX_MERCHANTS {
                    return Err(OrbitGuardError::TooManyMerchants);
                }
                list.push_back(merchant.clone());
            }
            env.storage().instance().set(&key, &true);
        } else {
            env.storage().instance().remove(&key);
            let mut next = Vec::new(&env);
            for addr in list.iter() {
                if addr != merchant {
                    next.push_back(addr);
                }
            }
            list = next;
        }

        env.storage().instance().set(&DataKey::MerchantList, &list);
        bump_instance(&env);

        MerchantChanged { merchant, allowed }.publish(&env);
        Ok(())
    }

    /// Owner emergency kill switch: pause or resume all agent payments.
    pub fn set_paused(env: Env, paused: bool) -> Result<(), OrbitGuardError> {
        let mut policy = load_policy(&env)?;
        policy.owner.require_auth();
        policy.paused = paused;
        env.storage().instance().set(&DataKey::Policy, &policy);
        bump_instance(&env);

        PauseChanged { paused }.publish(&env);
        Ok(())
    }

    /// Agent executes an HTTP 402 (MPP / x402) payment under on-chain policy enforcement.
    /// Records a replay-proof PaymentReceipt keyed by challenge_id.
    pub fn pay_402(
        env: Env,
        challenge_id: BytesN<32>,
        merchant: Address,
        token: Address,
        amount: i128,
        resource: String,
    ) -> Result<PaymentReceipt, OrbitGuardError> {
        let policy = load_policy(&env)?;
        policy.agent.require_auth();

        if policy.paused {
            return Err(OrbitGuardError::WalletPaused);
        }
        if token != policy.token {
            return Err(OrbitGuardError::WrongToken);
        }
        if amount <= 0 {
            return Err(OrbitGuardError::InvalidAmount);
        }
        if resource.len() > MAX_RESOURCE_LEN {
            return Err(OrbitGuardError::ResourceTooLong);
        }
        if !merchant_allowed(&env, &merchant) {
            return Err(OrbitGuardError::MerchantNotAllowed);
        }
        if amount > policy.max_per_tx {
            return Err(OrbitGuardError::ExceedsPerTxLimit);
        }

        let receipt_key = DataKey::Receipt(challenge_id.clone());
        if env.storage().persistent().has(&receipt_key) {
            return Err(OrbitGuardError::ChallengeAlreadyPaid);
        }

        let mut window = load_active_window(&env, policy.window_secs);
        let new_spent = window
            .spent
            .checked_add(amount)
            .ok_or(OrbitGuardError::Overflow)?;
        if new_spent > policy.daily_limit {
            return Err(OrbitGuardError::ExceedsDailyLimit);
        }

        let token_client = token::Client::new(&env, &policy.token);
        let contract_addr = env.current_contract_address();
        if token_client.balance(&contract_addr) < amount {
            return Err(OrbitGuardError::InsufficientVaultBalance);
        }

        let total_spent: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalSpent)
            .unwrap_or(0);
        let new_total_spent = total_spent
            .checked_add(amount)
            .ok_or(OrbitGuardError::Overflow)?;
        let total_tx: u32 = env
            .storage()
            .instance()
            .get(&DataKey::TotalTxCount)
            .unwrap_or(0);
        let new_total_tx = total_tx.checked_add(1).ok_or(OrbitGuardError::Overflow)?;

        // Execute SEP-41 token transfer from vault to approved merchant.
        token_client.transfer(&contract_addr, &merchant, &amount);

        window.spent = new_spent;
        window.tx_count = window.tx_count.saturating_add(1);
        env.storage().instance().set(&DataKey::SpendWindow, &window);
        env.storage()
            .instance()
            .set(&DataKey::TotalSpent, &new_total_spent);
        env.storage()
            .instance()
            .set(&DataKey::TotalTxCount, &new_total_tx);

        let paid_at = env.ledger().timestamp();
        let receipt = PaymentReceipt {
            challenge_id: challenge_id.clone(),
            merchant: merchant.clone(),
            token,
            amount,
            paid_at,
            resource: resource.clone(),
        };

        env.storage().persistent().set(&receipt_key, &receipt);
        env.storage().persistent().extend_ttl(
            &receipt_key,
            RECEIPT_LIFETIME_THRESHOLD,
            RECEIPT_BUMP_AMOUNT,
        );
        bump_instance(&env);

        PaymentExecuted {
            challenge_id,
            merchant,
            amount,
            window_spent: window.spent,
            paid_at,
            resource,
        }
        .publish(&env);

        Ok(receipt)
    }

    // ---- Read-only inspection views ----

    pub fn get_policy(env: Env) -> Result<Policy, OrbitGuardError> {
        load_policy(&env)
    }

    pub fn get_spend_window(env: Env) -> Result<SpendWindow, OrbitGuardError> {
        let policy = load_policy(&env)?;
        Ok(load_active_window(&env, policy.window_secs))
    }

    pub fn get_remaining_budget(env: Env) -> Result<i128, OrbitGuardError> {
        let policy = load_policy(&env)?;
        let window = load_active_window(&env, policy.window_secs);
        Ok((policy.daily_limit - window.spent).max(0))
    }

    pub fn is_merchant_allowed(env: Env, merchant: Address) -> bool {
        merchant_allowed(&env, &merchant)
    }

    pub fn get_merchants(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::MerchantList)
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Returns the receipt for a paid challenge. Archived receipts are restored
    /// automatically by the network when accessed, and an archived receipt still
    /// blocks replay, so expiry cannot be used to pay a challenge twice.
    pub fn get_receipt(env: Env, challenge_id: BytesN<32>) -> Option<PaymentReceipt> {
        env.storage()
            .persistent()
            .get(&DataKey::Receipt(challenge_id))
    }

    pub fn get_vault_balance(env: Env) -> Result<i128, OrbitGuardError> {
        let policy = load_policy(&env)?;
        let token_client = token::Client::new(&env, &policy.token);
        Ok(token_client.balance(&env.current_contract_address()))
    }

    pub fn get_totals(env: Env) -> (i128, u32) {
        let total_spent: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalSpent)
            .unwrap_or(0);
        let total_tx: u32 = env
            .storage()
            .instance()
            .get(&DataKey::TotalTxCount)
            .unwrap_or(0);
        (total_spent, total_tx)
    }
}

#[cfg(test)]
mod test;
