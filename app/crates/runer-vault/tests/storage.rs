//! What survives a restart: accounts in the keychain and
//! the store, logs re-verified from the store, keys opened again from them.

mod common;

use common::{Id, LogBuilder};
use runer_vault::storage::{Keychain, MemoryKeychain, MemoryStore, StorageError, Store};
use runer_vault::{Vault, VaultError};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use zeroize::Zeroizing;

const SERVER: &str = "https://runer.test";

#[derive(Clone, Default)]
struct Device {
    keychain: MemoryKeychain,
    store: MemoryStore,
}

impl Device {
    fn open(&self) -> Vault {
        Vault::open(Box::new(self.keychain.clone()), Box::new(self.store.clone())).unwrap()
    }
}

/// A confirmed sign-up with its Inbox applied, and one more list at epoch 1.
fn signed_up(d: &Device) -> (Vault, String, String, String) {
    let mut v = d.open();
    let s = v.start_sign_up(SERVER);
    v.confirm_sign_up(&s.account).unwrap();
    v.apply_log(&s.account, &s.inbox.id, &[s.inbox.entry]).unwrap();
    let list = v.create_list(&s.account).unwrap();
    v.apply_log(&s.account, &list.id, &[list.entry]).unwrap();
    let r = v.rotate(&s.account, &list.id).unwrap();
    v.apply_log(&s.account, &list.id, &[r]).unwrap();
    (v, s.account, s.inbox.id, list.id)
}

#[test]
fn accounts_logs_and_keys_survive_a_restart() {
    let d = Device::default();
    let (v, acct, inbox, list) = signed_up(&d);

    let mut after = d.open();
    assert_eq!(after.accounts(), v.accounts());
    let stored = &after.accounts()[0];
    assert_eq!((stored.account.as_str(), stored.server.as_str()), (acct.as_str(), SERVER));
    assert_eq!((stored.bundle_gen, stored.inbox.as_deref()), (1, Some(inbox.as_str())));
    assert_eq!(after.show_words(&acct).unwrap(), v.show_words(&acct).unwrap());
    assert_eq!(after.list_state(&acct, &list).unwrap(), v.list_state(&acct, &list).unwrap());
    // Rotating needs the current key: it was opened again from the stored log.
    let r = after.rotate(&acct, &list).unwrap();
    after.apply_log(&acct, &list, &[r]).unwrap();
    assert_eq!(d.open().list_state(&acct, &list).unwrap().epoch, 2);
}

/// Counts writes: on macOS each one can ask the user for Keychain access.
struct CountingKeychain(MemoryKeychain, Arc<AtomicUsize>);

impl Keychain for CountingKeychain {
    fn get(&self, name: &str) -> Result<Option<Zeroizing<Vec<u8>>>, StorageError> {
        self.0.get(name)
    }
    fn set(&mut self, name: &str, secret: &[u8]) -> Result<(), StorageError> {
        self.1.fetch_add(1, Ordering::SeqCst);
        self.0.set(name, secret)
    }
    fn delete(&mut self, name: &str) -> Result<(), StorageError> {
        self.0.delete(name)
    }
}

#[test]
fn a_restart_reloading_the_identity_does_not_write_the_keychain() {
    let d = Device::default();
    let mut v = d.open();
    let s = v.start_sign_up(SERVER);
    v.confirm_sign_up(&s.account).unwrap();

    let writes = Arc::new(AtomicUsize::new(0));
    let mut after =
        Vault::open(Box::new(CountingKeychain(d.keychain.clone(), writes.clone())), Box::new(d.store.clone())).unwrap();
    after.load_identity(&s.account, 1, &s.bundle).unwrap();
    assert_eq!(writes.load(Ordering::SeqCst), 0);
    assert_eq!(d.open().accounts()[0].identity, s.identity, "the record is still saved");
}

#[test]
fn a_pending_sign_up_or_sign_in_without_identity_is_not_kept() {
    let d = Device::default();
    let mut v = d.open();
    let s = v.start_sign_up(SERVER);
    let mut other = Vault::new();
    let words = {
        let o = other.start_sign_up(SERVER);
        other.confirm_sign_up(&o.account).unwrap()
    };
    v.sign_in(SERVER, &words.join(" ")).unwrap();
    assert!(v.accounts().is_empty());
    assert!(d.open().accounts().is_empty());
    v.confirm_sign_up(&s.account).unwrap();
    assert_eq!(d.open().accounts().len(), 1);
}

#[test]
fn sign_in_saves_the_account_once_the_identity_loads_and_checks_the_inbox() {
    let mut first = Vault::new();
    let s = first.start_sign_up(SERVER);
    let words = first.confirm_sign_up(&s.account).unwrap();

    let d = Device::default();
    let mut v = d.open();
    let (acct, _) = v.sign_in(SERVER, &words.join(" ")).unwrap();
    v.load_identity(&acct, 1, &s.bundle).unwrap();
    assert_eq!(d.open().accounts()[0].inbox, None);

    // Someone else's list is not an Inbox; our own private one is.
    let foreign = LogBuilder::create(Id::new());
    v.apply_log(&acct, &foreign.group, &foreign.entries).unwrap();
    assert!(matches!(v.set_inbox(&acct, &foreign.group), Err(VaultError::InvalidState(_))));
    assert_eq!(v.set_inbox(&acct, &s.inbox.id), Err(VaultError::UnknownList));
    v.apply_log(&acct, &s.inbox.id, &[s.inbox.entry]).unwrap();
    v.set_inbox(&acct, &s.inbox.id).unwrap();
    assert_eq!(d.open().accounts()[0].inbox.as_deref(), Some(s.inbox.id.as_str()));
}

#[test]
fn a_new_account_key_is_kept() {
    let d = Device::default();
    let (mut v, acct, _, _) = signed_up(&d);
    v.change_account_key(&acct).unwrap();
    let words = v.commit_account_key(&acct).unwrap();
    assert_eq!(d.open().show_words(&acct).unwrap(), words);
    assert_eq!(d.open().accounts()[0].bundle_gen, 2);
}

#[test]
fn a_pending_account_key_survives_a_restart_and_goes_when_settled() {
    let d = Device::default();
    let (mut v, acct, _, _) = signed_up(&d);
    let old_words = v.show_words(&acct).unwrap();
    let next = || d.keychain.get(&format!("account-next/{acct}")).unwrap();
    let r = v.change_account_key(&acct).unwrap();
    assert!(next().is_some(), "in the keychain before the request goes out");

    let mut after = d.open();
    assert_eq!(after.pending_account_key(&acct), v.pending_account_key(&acct));
    assert!(after.show_words(&acct).is_err());
    assert!(after.account_key_taken(&acct, 2, &r.bundle).unwrap());
    assert_eq!(after.change_account_key(&acct).unwrap().auth_pub, r.auth_pub);
    let words = after.commit_account_key(&acct).unwrap();
    assert!(next().is_none());
    assert_eq!(d.open().show_words(&acct).unwrap(), words);

    let mut v = d.open();
    v.change_account_key(&acct).unwrap();
    v.discard_account_key(&acct).unwrap();
    assert!(next().is_none());
    assert_eq!(d.open().show_words(&acct).unwrap(), words);
    assert_ne!(words, old_words);

    v.change_account_key(&acct).unwrap();
    v.sign_out(&acct).unwrap();
    assert!(next().is_none());
    assert!(d.store.scan("").unwrap().is_empty());
}

#[test]
fn a_pending_account_key_survives_losing_the_stores_record_of_it() {
    let d = Device::default();
    let (mut v, acct, _, _) = signed_up(&d);
    let r = v.change_account_key(&acct).unwrap();
    d.store.clone().delete(&format!("next/{acct}")).unwrap();
    let mut after = d.open();
    assert!(after.account_key_taken(&acct, 2, &r.bundle).unwrap());
    let words = after.commit_account_key(&acct).unwrap();
    assert_eq!(d.open().show_words(&acct).unwrap(), words);
}

/// Each way a commit can stop halfway: the new key alone, in both places, or not yet in place.
#[test]
fn a_commit_stopped_halfway_never_loses_the_new_key() {
    for stop in ["old key removed", "new key in both", "record only"] {
        let d = Device::default();
        let (mut v, acct, _, list) = signed_up(&d);
        let (main, next) = (format!("account/{acct}"), format!("account-next/{acct}"));
        let r = v.change_account_key(&acct).unwrap();
        let mut keychain = d.keychain.clone();
        let mut store = d.store.clone();
        let marker = store.get(&format!("next/{acct}")).unwrap().unwrap();
        let (old_key, new_key) = (keychain.get(&main).unwrap().unwrap(), keychain.get(&next).unwrap().unwrap());
        let words = v.commit_account_key(&acct).unwrap();
        store.put(&format!("next/{acct}"), &marker).unwrap();
        keychain.set(&next, &new_key).unwrap();
        match stop {
            "old key removed" => keychain.delete(&main).unwrap(),
            "record only" => keychain.set(&main, &old_key).unwrap(),
            _ => {}
        }

        let mut after = d.open();
        if stop == "record only" {
            assert!(after.account_key_taken(&acct, 2, &r.bundle).unwrap());
            assert_eq!(after.commit_account_key(&acct).unwrap(), words);
        }
        assert_eq!(after.show_words(&acct).unwrap(), words, "{stop}");
        assert_eq!(after.accounts()[0].bundle_gen, 2, "{stop}");
        assert!(after.list_state(&acct, &list).is_ok(), "{stop}");
        assert_eq!(d.keychain.get(&next).unwrap(), None, "{stop}");
        assert_eq!(d.open().show_words(&acct).unwrap(), words, "{stop}");
    }
}

#[test]
fn sign_out_and_forget_list_remove_what_was_stored() {
    let d = Device::default();
    let (mut v, acct, inbox, list) = signed_up(&d);
    v.forget_list(&acct, &list).unwrap();
    let after = d.open();
    assert_eq!(after.list_state(&acct, &list), Err(VaultError::UnknownList));
    assert!(after.list_state(&acct, &inbox).is_ok());

    v.sign_out(&acct).unwrap();
    assert!(d.open().accounts().is_empty());
    assert!(d.store.scan("").unwrap().is_empty());
    assert_eq!(d.keychain.get(&format!("account/{acct}")).unwrap(), None);
}

#[test]
fn a_damaged_log_is_dropped_and_a_lost_cache_key_clears_the_store() {
    let d = Device::default();
    let (_, acct, inbox, list) = signed_up(&d);
    let mut store = d.store.clone();
    let (name, _) = store.scan(&format!("log/{acct}/{list}/")).unwrap().remove(0);
    store.put(&name, b"garbage").unwrap();
    let after = d.open();
    assert_eq!(after.list_state(&acct, &list), Err(VaultError::UnknownList), "comes back from the server");
    assert!(after.list_state(&acct, &inbox).is_ok());
    assert!(store.scan(&format!("log/{acct}/{list}/")).unwrap().is_empty());

    let mut keychain = d.keychain.clone();
    keychain.delete("cache-key").unwrap();
    assert!(d.open().accounts().is_empty());
    assert!(store.scan("acct/").unwrap().is_empty());
}

#[test]
fn the_device_id_is_per_account_and_survives_a_restart() {
    let d = Device::default();
    let mut v = d.open();
    let a = v.start_sign_up(SERVER);
    let b = v.start_sign_up(SERVER);
    let id = v.device_id(&a.account).unwrap();
    assert_ne!(id, v.device_id(&b.account).unwrap(), "two accounts on one device can't be linked by it");
    v.confirm_sign_up(&a.account).unwrap();
    assert_eq!(v.device_id(&a.account).unwrap(), id, "the id sent at sign-up is the one kept");
    assert_eq!(d.open().device_id(&a.account).unwrap(), id);
    assert!(matches!(v.device_id("acct_nobody"), Err(VaultError::UnknownAccount)));
}

/// A record from before X-Wing (versions 1 and 2, an X25519 key where the
/// X-Wing seed is now) isn't read: the account is gone from the device, and
/// its holder signs in again, never with that key taken for an X-Wing seed.
#[test]
fn a_record_from_before_x_wing_is_not_read() {
    use runer_crypto::primitives::{aes_gcm_open_box, aes_gcm_seal_box};
    for version in [1u8, 2] {
        let d = Device::default();
        let (v, acct, _, _) = signed_up(&d);
        assert_eq!(v.accounts().len(), 1);

        let name = format!("acct/{acct}");
        let cache_key = d.keychain.get("cache-key").unwrap().unwrap();
        let mut store = d.store.clone();
        let p = aes_gcm_open_box(&cache_key, &store.get(&name).unwrap().unwrap(), name.as_bytes()).unwrap();
        assert_eq!(p[0], 3);
        let old = [&[version][..], &p[1..]].concat();
        store.put(&name, &aes_gcm_seal_box(&cache_key, &old, name.as_bytes(), None).unwrap()).unwrap();

        assert!(d.open().accounts().is_empty(), "version {version}");
    }
}
