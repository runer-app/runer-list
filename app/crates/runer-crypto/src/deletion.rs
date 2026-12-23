//! A list's signed deletion (E2EE §8.5): the owner's word that a list is
//! deleted, so their other devices don't take a list the server lost for one
//! the user deleted.

use crate::Result;
use crate::labels;
use crate::primitives::{KEY_LEN, SIG_LEN, SigningKeyPair, ed25519_verify, require_len};

/// `label ‖ 0x00 ‖ list_id(32)`: what the owner's identity key signs.
pub fn deletion_message(list_id: &[u8]) -> Result<Vec<u8>> {
    require_len("list id", list_id, KEY_LEN)?;
    Ok([&labels::labelled(labels::DELETE_LIST)[..], list_id].concat())
}

pub fn sign_deletion(owner: &SigningKeyPair, list_id: &[u8]) -> Result<[u8; SIG_LEN]> {
    Ok(owner.sign(&deletion_message(list_id)?))
}

pub fn verify_deletion(owner_pub: &[u8], list_id: &[u8], sig: &[u8]) -> bool {
    deletion_message(list_id).is_ok_and(|m| ed25519_verify(owner_pub, &m, sig))
}
