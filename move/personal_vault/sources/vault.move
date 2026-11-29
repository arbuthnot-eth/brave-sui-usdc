/// PersonalVault — user-owned Walrus + Seal vault with scoped, revocable
/// strawman AgentCaps. Seal key servers dry-run `seal_approve_*` (id first,
/// no side effects). Coin limits use official `sui::allowance`; this module
/// enforces non-coin scopes and stores the allowance ID on the cap.
module personal_vault::vault;

use std::string::String;
use sui::clock::Clock;
use sui::event;
use sui::table::{Self, Table};

// ── Scopes ──────────────────────────────────────────────────────────
const READ_VAULT: u64 = 1;
const WRITE_STORAGE: u64 = 2;
const APPEND_MEMORY: u64 = 4;
const READ_MEMORY: u64 = 8;
const SPEND_USDC: u64 = 16;

// ── Identity / domains ──────────────────────────────────────────────
/// id = vault_id (32) || domain (1) || reserved (1) || key_version u16 LE (2) || reserved (4)
const DOMAIN_VAULT: u8 = 0;
const DOMAIN_MEMORY: u8 = 1;
const IDENTITY_LEN: u64 = 40;
const KIND_FILE: u8 = 0;
const KIND_MEMORY: u8 = 1;

// ── Errors ──────────────────────────────────────────────────────────
const ENotOwner: u64 = 0;
const EWrongVault: u64 = 1;
const EInvalidId: u64 = 2;
const ENotAgent: u64 = 3;
const ERevoked: u64 = 4;
const EExpired: u64 = 5;
const ENoScope: u64 = 6;
const EInvalidKind: u64 = 7;
const EInvalidDomain: u64 = 8;

// ── Types ───────────────────────────────────────────────────────────
public struct PersonalVault has key {
    id: UID,
    owner: address,
    created_ms: u64,
    key_version: u16,
    blobs: vector<BlobRecord>,
    memory: MemoryHead,
    agents: Table<ID, address>,
}

public struct VaultOwnerCap has key {
    id: UID,
    vault_id: ID,
}

public struct BlobRecord has store, drop {
    walrus_blob_id: vector<u8>,
    walrus_object_id: Option<ID>,
    seal_id: vector<u8>,
    content_type: String,
    size_bytes: u64,
    kind: u8,
    created_ms: u64,
    prev_blob_id: Option<vector<u8>>,
}

public struct MemoryHead has store {
    latest_blob_id: vector<u8>,
    latest_object_id: Option<ID>,
    version: u64,
    content_hash: vector<u8>,
}

public struct AgentCap has key {
    id: UID,
    vault_id: ID,
    agent: address,
    scopes: u64,
    usdc_allowance_id: Option<ID>,
    expires_ms: u64,
    revoked: bool,
    label: String,
}

/// Witness reserved for app-bound `sui::allowance::propose_for_app`.
public struct SpendPermit has drop {}

public fun spend_permit(): SpendPermit { SpendPermit {} }

// ── Events ──────────────────────────────────────────────────────────
public struct VaultCreated has copy, drop { vault_id: ID, owner: address }
public struct BlobRegistered has copy, drop { vault_id: ID, kind: u8, index: u64 }
public struct MemoryUpdated has copy, drop { vault_id: ID, version: u64 }
public struct AgentMinted has copy, drop { vault_id: ID, cap_id: ID, agent: address, scopes: u64 }
public struct AgentRevoked has copy, drop { vault_id: ID, cap_id: ID }

// ── Identity helpers ────────────────────────────────────────────────
public fun make_identity(vault_id: ID, domain: u8, key_version: u16): vector<u8> {
    assert!(domain == DOMAIN_VAULT || domain == DOMAIN_MEMORY, EInvalidDomain);
    let addr_bytes = sui::address::to_bytes(object::id_to_address(&vault_id));
    let mut id = vector[];
    let mut i = 0u64;
    while (i < 32) {
        id.push_back(*addr_bytes.borrow(i));
        i = i + 1;
    };
    id.push_back(domain);
    id.push_back(0u8);
    // key_version as u16 little-endian
    id.push_back(((key_version as u64) & 0xff) as u8);
    id.push_back((((key_version as u64) >> 8) & 0xff) as u8);
    id.push_back(0u8);
    id.push_back(0u8);
    id.push_back(0u8);
    id.push_back(0u8);
    id
}

fun id_prefix_is_vault(id: &vector<u8>, vault_id: ID): bool {
    if (id.length() != IDENTITY_LEN) return false;
    let addr_bytes = sui::address::to_bytes(object::id_to_address(&vault_id));
    let mut i = 0u64;
    while (i < 32) {
        if (*id.borrow(i) != *addr_bytes.borrow(i)) return false;
        i = i + 1;
    };
    true
}

fun identity_domain(id: &vector<u8>): u8 { *id.borrow(32) }

// ── Views ───────────────────────────────────────────────────────────
public fun vault_id(vault: &PersonalVault): ID { object::id(vault) }
public fun owner(vault: &PersonalVault): address { vault.owner }
public fun key_version(vault: &PersonalVault): u16 { vault.key_version }
public fun blob_count(vault: &PersonalVault): u64 { vault.blobs.length() }
public fun memory_version(vault: &PersonalVault): u64 { vault.memory.version }
public fun memory_blob_id(vault: &PersonalVault): vector<u8> { vault.memory.latest_blob_id }
public fun memory_content_hash(vault: &PersonalVault): vector<u8> { vault.memory.content_hash }
public fun owner_cap_vault_id(cap: &VaultOwnerCap): ID { cap.vault_id }
public fun agent_id(cap: &AgentCap): ID { object::id(cap) }
public fun agent_vault_id(cap: &AgentCap): ID { cap.vault_id }
public fun agent_address(cap: &AgentCap): address { cap.agent }
public fun agent_scopes(cap: &AgentCap): u64 { cap.scopes }
public fun agent_revoked(cap: &AgentCap): bool { cap.revoked }
public fun agent_expires_ms(cap: &AgentCap): u64 { cap.expires_ms }
public fun agent_allowance_id(cap: &AgentCap): Option<ID> { cap.usdc_allowance_id }


public fun read_vault(): u64 { READ_VAULT }
public fun write_storage(): u64 { WRITE_STORAGE }
public fun append_memory(): u64 { APPEND_MEMORY }
public fun read_memory(): u64 { READ_MEMORY }
public fun spend_usdc(): u64 { SPEND_USDC }
public fun domain_vault(): u8 { DOMAIN_VAULT }
public fun domain_memory(): u8 { DOMAIN_MEMORY }
public fun identity_len(): u64 { IDENTITY_LEN }
public fun kind_file(): u8 { KIND_FILE }
public fun kind_memory(): u8 { KIND_MEMORY }

public fun e_not_owner(): u64 { ENotOwner }
public fun e_wrong_vault(): u64 { EWrongVault }
public fun e_invalid_id(): u64 { EInvalidId }
public fun e_not_agent(): u64 { ENotAgent }
public fun e_revoked(): u64 { ERevoked }
public fun e_expired(): u64 { EExpired }
public fun e_no_scope(): u64 { ENoScope }
public fun e_invalid_kind(): u64 { EInvalidKind }
public fun e_invalid_domain(): u64 { EInvalidDomain }

// ── Internal checks ─────────────────────────────────────────────────
fun assert_owner(vault: &PersonalVault, cap: &VaultOwnerCap, ctx: &TxContext) {
    assert!(cap.vault_id == object::id(vault), EWrongVault);
    assert!(ctx.sender() == vault.owner, ENotOwner);
}

fun assert_agent_live(vault: &PersonalVault, cap: &AgentCap, clock: &Clock, ctx: &TxContext) {
    assert!(!cap.revoked, ERevoked);
    assert!(clock.timestamp_ms() < cap.expires_ms, EExpired);
    assert!(cap.vault_id == object::id(vault), EWrongVault);
    assert!(ctx.sender() == cap.agent, ENotAgent);
}

fun assert_scope(cap: &AgentCap, scope: u64) {
    assert!(cap.scopes & scope != 0, ENoScope);
}

// ── Mutating entries ────────────────────────────────────────────────
public fun create_vault(clock: &Clock, ctx: &mut TxContext) {
    let id = object::new(ctx);
    let vid = object::uid_to_inner(&id);
    let vault = PersonalVault {
        id,
        owner: ctx.sender(),
        created_ms: clock.timestamp_ms(),
        key_version: 0,
        blobs: vector[],
        memory: MemoryHead {
            latest_blob_id: vector[],
            latest_object_id: option::none(),
            version: 0,
            content_hash: vector[],
        },
        agents: table::new(ctx),
    };
    event::emit(VaultCreated { vault_id: vid, owner: ctx.sender() });
    transfer::share_object(vault);
    transfer::transfer(VaultOwnerCap { id: object::new(ctx), vault_id: vid }, ctx.sender());
}

public fun register_blob(
    vault: &mut PersonalVault,
    owner_cap: &VaultOwnerCap,
    walrus_blob_id: vector<u8>,
    walrus_object_id: Option<ID>,
    seal_id: vector<u8>,
    content_type: String,
    size_bytes: u64,
    kind: u8,
    prev_blob_id: Option<vector<u8>>,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert_owner(vault, owner_cap, ctx);
    push_blob(vault, walrus_blob_id, walrus_object_id, seal_id, content_type, size_bytes, kind, prev_blob_id, clock);
}

public fun register_blob_as_agent(
    vault: &mut PersonalVault,
    cap: &AgentCap,
    walrus_blob_id: vector<u8>,
    walrus_object_id: Option<ID>,
    seal_id: vector<u8>,
    content_type: String,
    size_bytes: u64,
    kind: u8,
    prev_blob_id: Option<vector<u8>>,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert_agent_live(vault, cap, clock, ctx);
    if (kind == KIND_FILE) {
        assert_scope(cap, WRITE_STORAGE);
    } else {
        assert!(kind == KIND_MEMORY, EInvalidKind);
        assert_scope(cap, APPEND_MEMORY);
    };
    push_blob(vault, walrus_blob_id, walrus_object_id, seal_id, content_type, size_bytes, kind, prev_blob_id, clock);
}

fun push_blob(
    vault: &mut PersonalVault,
    walrus_blob_id: vector<u8>,
    walrus_object_id: Option<ID>,
    seal_id: vector<u8>,
    content_type: String,
    size_bytes: u64,
    kind: u8,
    prev_blob_id: Option<vector<u8>>,
    clock: &Clock,
) {
    assert!(kind == KIND_FILE || kind == KIND_MEMORY, EInvalidKind);
    assert!(seal_id.length() == IDENTITY_LEN, EInvalidId);
    vault.blobs.push_back(BlobRecord {
        walrus_blob_id,
        walrus_object_id,
        seal_id,
        content_type,
        size_bytes,
        kind,
        created_ms: clock.timestamp_ms(),
        prev_blob_id,
    });
    event::emit(BlobRegistered {
        vault_id: object::id(vault),
        kind,
        index: vault.blobs.length() - 1,
    });
}

public fun set_memory_head(
    vault: &mut PersonalVault,
    owner_cap: &VaultOwnerCap,
    latest_blob_id: vector<u8>,
    latest_object_id: Option<ID>,
    content_hash: vector<u8>,
    ctx: &TxContext,
) {
    assert_owner(vault, owner_cap, ctx);
    write_memory_head(vault, latest_blob_id, latest_object_id, content_hash);
}

public fun set_memory_head_as_agent(
    vault: &mut PersonalVault,
    cap: &AgentCap,
    latest_blob_id: vector<u8>,
    latest_object_id: Option<ID>,
    content_hash: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert_agent_live(vault, cap, clock, ctx);
    assert_scope(cap, APPEND_MEMORY);
    write_memory_head(vault, latest_blob_id, latest_object_id, content_hash);
}

fun write_memory_head(
    vault: &mut PersonalVault,
    latest_blob_id: vector<u8>,
    latest_object_id: Option<ID>,
    content_hash: vector<u8>,
) {
    vault.memory.latest_blob_id = latest_blob_id;
    vault.memory.latest_object_id = latest_object_id;
    vault.memory.content_hash = content_hash;
    vault.memory.version = vault.memory.version + 1;
    event::emit(MemoryUpdated { vault_id: object::id(vault), version: vault.memory.version });
}

public fun mint_agent(
    vault: &mut PersonalVault,
    owner_cap: &VaultOwnerCap,
    agent: address,
    scopes: u64,
    expires_ms: u64,
    usdc_allowance_id: Option<ID>,
    label: String,
    clock: &Clock,
    ctx: &mut TxContext,
) {
    assert_owner(vault, owner_cap, ctx);
    assert!(clock.timestamp_ms() < expires_ms, EExpired);
    if (usdc_allowance_id.is_some()) {
        assert!(scopes & SPEND_USDC != 0, ENoScope);
    };
    let id = object::new(ctx);
    let cap_id = object::uid_to_inner(&id);
    table::add(&mut vault.agents, cap_id, agent);
    event::emit(AgentMinted { vault_id: object::id(vault), cap_id, agent, scopes });
    transfer::share_object(AgentCap {
        id,
        vault_id: object::id(vault),
        agent,
        scopes,
        usdc_allowance_id,
        expires_ms,
        revoked: false,
        label,
    });
}

public fun revoke_agent(
    vault: &mut PersonalVault,
    owner_cap: &VaultOwnerCap,
    cap: &mut AgentCap,
    ctx: &TxContext,
) {
    assert_owner(vault, owner_cap, ctx);
    assert!(cap.vault_id == object::id(vault), EWrongVault);
    cap.revoked = true;
    event::emit(AgentRevoked { vault_id: object::id(vault), cap_id: object::id(cap) });
}

public fun update_scopes(
    vault: &PersonalVault,
    owner_cap: &VaultOwnerCap,
    cap: &mut AgentCap,
    scopes: u64,
    ctx: &TxContext,
) {
    assert_owner(vault, owner_cap, ctx);
    assert!(cap.vault_id == object::id(vault), EWrongVault);
    assert!(!cap.revoked, ERevoked);
    cap.scopes = scopes;
}

public fun rotate_agent_key(
    vault: &mut PersonalVault,
    owner_cap: &VaultOwnerCap,
    cap: &mut AgentCap,
    new_agent: address,
    ctx: &TxContext,
) {
    assert_owner(vault, owner_cap, ctx);
    assert!(cap.vault_id == object::id(vault), EWrongVault);
    assert!(!cap.revoked, ERevoked);
    let cap_id = object::id(cap);
    if (table::contains(&vault.agents, cap_id)) {
        table::remove(&mut vault.agents, cap_id);
    };
    table::add(&mut vault.agents, cap_id, new_agent);
    cap.agent = new_agent;
}

public fun set_agent_allowance(
    vault: &PersonalVault,
    owner_cap: &VaultOwnerCap,
    cap: &mut AgentCap,
    usdc_allowance_id: Option<ID>,
    ctx: &TxContext,
) {
    assert_owner(vault, owner_cap, ctx);
    assert!(cap.vault_id == object::id(vault), EWrongVault);
    cap.usdc_allowance_id = usdc_allowance_id;
}

public fun bump_key_version(
    vault: &mut PersonalVault,
    owner_cap: &VaultOwnerCap,
    ctx: &TxContext,
) {
    assert_owner(vault, owner_cap, ctx);
    vault.key_version = vault.key_version + 1;
}

// ── Seal approval (side-effect free, `id` is the first argument) ────
entry fun seal_approve_owner(id: vector<u8>, vault: &PersonalVault, ctx: &TxContext) {
    assert!(id.length() == IDENTITY_LEN, EInvalidId);
    assert!(ctx.sender() == vault.owner, ENotOwner);
    assert!(id_prefix_is_vault(&id, object::id(vault)), EInvalidId);
    let domain = identity_domain(&id);
    assert!(domain == DOMAIN_VAULT || domain == DOMAIN_MEMORY, EInvalidDomain);
}

entry fun seal_approve_agent(
    id: vector<u8>,
    vault: &PersonalVault,
    cap: &AgentCap,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert!(id.length() == IDENTITY_LEN, EInvalidId);
    assert!(!cap.revoked, ERevoked);
    assert!(clock.timestamp_ms() < cap.expires_ms, EExpired);
    assert!(cap.vault_id == object::id(vault), EWrongVault);
    assert!(ctx.sender() == cap.agent, ENotAgent);
    assert!(id_prefix_is_vault(&id, object::id(vault)), EInvalidId);
    let domain = identity_domain(&id);
    if (domain == DOMAIN_VAULT) {
        assert!(cap.scopes & READ_VAULT != 0, ENoScope);
    } else {
        assert!(domain == DOMAIN_MEMORY, EInvalidDomain);
        assert!(cap.scopes & READ_MEMORY != 0, ENoScope);
    };
}


// ── Test-only wrappers (entry funs stay non-public for Seal upgrades) ─
#[test_only]
public fun seal_approve_owner_for_testing(id: vector<u8>, vault: &PersonalVault, ctx: &TxContext) {
    seal_approve_owner(id, vault, ctx);
}

#[test_only]
public fun seal_approve_agent_for_testing(
    id: vector<u8>,
    vault: &PersonalVault,
    cap: &AgentCap,
    clock: &Clock,
    ctx: &TxContext,
) {
    seal_approve_agent(id, vault, cap, clock, ctx);
}
