#[test_only]
module personal_vault::vault_tests;

use personal_vault::vault::{Self, PersonalVault, VaultOwnerCap, AgentCap};
use sui::clock;
use sui::test_scenario as ts;

const OWNER: address = @0xA11CE;
const AGENT: address = @0xB0B;
const STRANGER: address = @0xBAD;
const START_MS: u64 = 1_000_000;
const EXPIRY_MS: u64 = 10_000_000;

fun setup(scenario: &mut ts::Scenario) {
    scenario.next_tx(OWNER);
    let mut clock = clock::create_for_testing(scenario.ctx());
    clock.set_for_testing(START_MS);
    vault::create_vault(&clock, scenario.ctx());
    clock.share_for_testing();
}

fun mint_default_agent(scenario: &mut ts::Scenario, scopes: u64, expires_ms: u64) {
    scenario.next_tx(OWNER);
    let mut vault = scenario.take_shared<PersonalVault>();
    let owner_cap = scenario.take_from_sender<VaultOwnerCap>();
    let clock = scenario.take_shared<clock::Clock>();
    vault::mint_agent(
        &mut vault,
        &owner_cap,
        AGENT,
        scopes,
        expires_ms,
        option::none(),
        std::string::utf8(b"runner"),
        &clock,
        scenario.ctx(),
    );
    ts::return_shared(vault);
    ts::return_shared(clock);
    scenario.return_to_sender(owner_cap);
}

#[test]
fun owner_can_decrypt_vault_and_memory_domains() {
    let mut scenario = ts::begin(OWNER);
    setup(&mut scenario);

    scenario.next_tx(OWNER);
    let vault = scenario.take_shared<PersonalVault>();
    let id_vault = vault::make_identity(vault::vault_id(&vault), vault::domain_vault(), 0);
    let id_mem = vault::make_identity(vault::vault_id(&vault), vault::domain_memory(), 0);
    vault::seal_approve_owner_for_testing(id_vault, &vault, scenario.ctx());
    vault::seal_approve_owner_for_testing(id_mem, &vault, scenario.ctx());
    ts::return_shared(vault);
    scenario.end();
}

#[test]
fun agent_with_read_memory_can_decrypt_memory() {
    let mut scenario = ts::begin(OWNER);
    setup(&mut scenario);
    mint_default_agent(&mut scenario, vault::read_memory(), EXPIRY_MS);

    scenario.next_tx(AGENT);
    let vault = scenario.take_shared<PersonalVault>();
    let cap = scenario.take_shared<AgentCap>();
    let clock = scenario.take_shared<clock::Clock>();
    let id_mem = vault::make_identity(vault::vault_id(&vault), vault::domain_memory(), 0);
    vault::seal_approve_agent_for_testing(id_mem, &vault, &cap, &clock, scenario.ctx());
    ts::return_shared(vault);
    ts::return_shared(cap);
    ts::return_shared(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = 6, location = personal_vault::vault)]
fun read_memory_cannot_open_vault_domain() {
    let mut scenario = ts::begin(OWNER);
    setup(&mut scenario);
    mint_default_agent(&mut scenario, vault::read_memory(), EXPIRY_MS);

    scenario.next_tx(AGENT);
    let vault = scenario.take_shared<PersonalVault>();
    let cap = scenario.take_shared<AgentCap>();
    let clock = scenario.take_shared<clock::Clock>();
    let id_vault = vault::make_identity(vault::vault_id(&vault), vault::domain_vault(), 0);
    vault::seal_approve_agent_for_testing(id_vault, &vault, &cap, &clock, scenario.ctx());
    ts::return_shared(vault);
    ts::return_shared(cap);
    ts::return_shared(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = 5, location = personal_vault::vault)]
fun expired_agent_is_rejected() {
    let mut scenario = ts::begin(OWNER);
    setup(&mut scenario);
    mint_default_agent(&mut scenario, vault::read_memory() | vault::read_vault(), EXPIRY_MS);

    scenario.next_tx(AGENT);
    let vault = scenario.take_shared<PersonalVault>();
    let cap = scenario.take_shared<AgentCap>();
    let mut clock = scenario.take_shared<clock::Clock>();
    clock.set_for_testing(EXPIRY_MS);
    let id_mem = vault::make_identity(vault::vault_id(&vault), vault::domain_memory(), 0);
    vault::seal_approve_agent_for_testing(id_mem, &vault, &cap, &clock, scenario.ctx());
    ts::return_shared(vault);
    ts::return_shared(cap);
    ts::return_shared(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = 4, location = personal_vault::vault)]
fun revoked_agent_is_rejected() {
    let mut scenario = ts::begin(OWNER);
    setup(&mut scenario);
    mint_default_agent(&mut scenario, vault::read_memory(), EXPIRY_MS);

    scenario.next_tx(OWNER);
    {
        let mut vault = scenario.take_shared<PersonalVault>();
        let owner_cap = scenario.take_from_sender<VaultOwnerCap>();
        let mut cap = scenario.take_shared<AgentCap>();
        vault::revoke_agent(&mut vault, &owner_cap, &mut cap, scenario.ctx());
        assert!(vault::agent_revoked(&cap));
        ts::return_shared(vault);
        ts::return_shared(cap);
        scenario.return_to_sender(owner_cap);
    };

    scenario.next_tx(AGENT);
    let vault = scenario.take_shared<PersonalVault>();
    let cap = scenario.take_shared<AgentCap>();
    let clock = scenario.take_shared<clock::Clock>();
    let id_mem = vault::make_identity(vault::vault_id(&vault), vault::domain_memory(), 0);
    vault::seal_approve_agent_for_testing(id_mem, &vault, &cap, &clock, scenario.ctx());
    ts::return_shared(vault);
    ts::return_shared(cap);
    ts::return_shared(clock);
    scenario.end();
}

#[test, expected_failure(abort_code = 0, location = personal_vault::vault)]
fun stranger_cannot_use_owner_policy() {
    let mut scenario = ts::begin(OWNER);
    setup(&mut scenario);

    scenario.next_tx(STRANGER);
    let vault = scenario.take_shared<PersonalVault>();
    let id_vault = vault::make_identity(vault::vault_id(&vault), vault::domain_vault(), 0);
    vault::seal_approve_owner_for_testing(id_vault, &vault, scenario.ctx());
    ts::return_shared(vault);
    scenario.end();
}

#[test]
fun owner_registers_blob_and_updates_memory() {
    let mut scenario = ts::begin(OWNER);
    setup(&mut scenario);

    scenario.next_tx(OWNER);
    let mut vault = scenario.take_shared<PersonalVault>();
    let owner_cap = scenario.take_from_sender<VaultOwnerCap>();
    let clock = scenario.take_shared<clock::Clock>();
    let seal_id = vault::make_identity(vault::vault_id(&vault), vault::domain_vault(), 0);
    vault::register_blob(
        &mut vault,
        &owner_cap,
        b"walrus-blob-1",
        option::none(),
        seal_id,
        std::string::utf8(b"text/plain"),
        12,
        vault::kind_file(),
        option::none(),
        &clock,
        scenario.ctx(),
    );
    vault::set_memory_head(
        &mut vault,
        &owner_cap,
        b"walrus-mem-1",
        option::none(),
        b"hash",
        scenario.ctx(),
    );
    assert!(vault::blob_count(&vault) == 1);
    assert!(vault::memory_version(&vault) == 1);
    ts::return_shared(vault);
    ts::return_shared(clock);
    scenario.return_to_sender(owner_cap);
    scenario.end();
}
