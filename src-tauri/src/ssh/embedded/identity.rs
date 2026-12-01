#![cfg(any(target_os = "ios", test))]

use std::sync::Arc;

use russh::keys::{
    ssh_key::private::{Ed25519Keypair, Ed25519PrivateKey, KeypairData},
    PrivateKey,
};
use zeroize::Zeroizing;

const IDENTITY_ERROR: &str = "ios_ssh_identity";
const SEED_LEN: usize = Ed25519PrivateKey::BYTE_SIZE;
type IdentityResult<T> = Result<T, &'static str>;

#[derive(Default)]
struct Seed(Zeroizing<[u8; SEED_LEN]>);

impl AsRef<[u8]> for Seed {
    fn as_ref(&self) -> &[u8] {
        &self.0[..]
    }
}

trait IdentityStore {
    fn read(&mut self) -> IdentityResult<Option<PrivateKey>>;
    fn add(&mut self, seed: &Arc<Seed>) -> IdentityResult<AddOutcome>;
}

enum AddOutcome {
    Added,
    Duplicate,
}

fn key_from_seed(bytes: &[u8]) -> IdentityResult<PrivateKey> {
    let seed: &[u8; SEED_LEN] = bytes.try_into().map_err(|_| IDENTITY_ERROR)?;
    PrivateKey::new(KeypairData::Ed25519(Ed25519Keypair::from_seed(seed)), "")
        .map_err(|_| IDENTITY_ERROR)
}

fn load_or_create(
    store: &mut impl IdentityStore,
    fill: impl FnOnce(&mut [u8]) -> IdentityResult<()>,
) -> IdentityResult<PrivateKey> {
    if let Some(key) = store.read()? {
        return Ok(key);
    }

    let mut seed = Arc::<Seed>::default();
    fill(&mut Arc::get_mut(&mut seed).ok_or(IDENTITY_ERROR)?.0[..])?;
    match store.add(&seed)? {
        AddOutcome::Added => key_from_seed(seed.0.as_slice()),
        AddOutcome::Duplicate => {
            // Use only the persisted winner if another process created the item.
            drop(seed);
            store.read()?.ok_or(IDENTITY_ERROR)
        }
    }
}

#[cfg(target_os = "ios")]
pub(super) fn load_identity() -> Result<PrivateKey, &'static str> {
    keychain::Keychain.read()?.ok_or(IDENTITY_ERROR)
}

#[cfg(target_os = "ios")]
pub(super) fn provision_identity() -> Result<PrivateKey, &'static str> {
    use std::sync::Mutex;

    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().map_err(|_| IDENTITY_ERROR)?;
    load_or_create(&mut keychain::Keychain, |seed| {
        getrandom::fill(seed).map_err(|_| IDENTITY_ERROR)
    })
}

#[cfg(target_os = "ios")]
mod keychain {
    use std::ptr;

    use core_foundation::{
        base::{CFType, TCFType},
        boolean::CFBoolean,
        data::CFData,
        dictionary::CFMutableDictionary,
        string::{CFString, CFStringRef},
    };
    use security_framework_sys::{
        access_control::kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        base::{
            errSecDuplicateItem as DUPLICATE_ITEM, errSecItemNotFound as ITEM_NOT_FOUND,
            errSecSuccess as SUCCESS,
        },
        item::{
            kSecAttrAccount, kSecAttrService, kSecAttrSynchronizable, kSecClass,
            kSecClassGenericPassword, kSecReturnData, kSecValueData,
        },
        keychain_item::{SecItemAdd, SecItemCopyMatching},
    };

    use super::*;

    // Declared in SecItem.h but not exported by security-framework-sys.
    unsafe extern "C" {
        static kSecAttrAccessible: CFStringRef;
    }

    pub(super) struct Keychain;

    fn item_query(seed: Option<CFData>) -> CFMutableDictionary<CFString, CFType> {
        let mut query = CFMutableDictionary::new();
        // Without a shared access group, iOS uses the app's private keychain group.
        // SAFETY: Security exports these keys and class/protection values as CFStrings.
        unsafe {
            let string = |value| CFString::wrap_under_get_rule(value);
            query.set(
                string(kSecClass),
                string(kSecClassGenericPassword).into_CFType(),
            );
            query.set(
                string(kSecAttrService),
                CFString::from_static_string("com.destiner.tau").into_CFType(),
            );
            query.set(
                string(kSecAttrAccount),
                CFString::from_static_string("embedded-ssh-ed25519").into_CFType(),
            );
            query.set(
                string(kSecAttrSynchronizable),
                CFBoolean::false_value().into_CFType(),
            );
            if let Some(seed) = seed {
                query.set(string(kSecValueData), seed.into_CFType());
                query.set(
                    string(kSecAttrAccessible),
                    string(kSecAttrAccessibleWhenUnlockedThisDeviceOnly).into_CFType(),
                );
            } else {
                query.set(
                    string(kSecReturnData),
                    CFBoolean::true_value().into_CFType(),
                );
            }
        }
        query
    }

    impl IdentityStore for Keychain {
        fn read(&mut self) -> IdentityResult<Option<PrivateKey>> {
            let query = item_query(None);
            let mut result = ptr::null();
            // SAFETY: The query is live and result points to a writable CFTypeRef slot.
            let status = unsafe { SecItemCopyMatching(query.as_concrete_TypeRef(), &mut result) };
            let value = if result.is_null() {
                None
            } else {
                // SAFETY: Security transfers ownership of a non-null result.
                Some(unsafe { CFType::wrap_under_create_rule(result) })
            };
            match status {
                ITEM_NOT_FOUND if value.is_none() => Ok(None),
                SUCCESS => {
                    let data = value
                        .and_then(CFType::downcast_into::<CFData>)
                        .ok_or(IDENTITY_ERROR)?;
                    key_from_seed(data.bytes()).map(Some)
                }
                _ => Err(IDENTITY_ERROR),
            }
        }

        fn add(&mut self, seed: &Arc<Seed>) -> IdentityResult<AddOutcome> {
            // CFData retains the zeroizing allocation rather than copying the seed.
            let data = CFData::from_arc(Arc::clone(seed));
            let query = item_query(Some(data));
            // SAFETY: The query is live; a null output pointer discards the result.
            match unsafe { SecItemAdd(query.as_concrete_TypeRef(), ptr::null_mut()) } {
                SUCCESS => Ok(AddOutcome::Added),
                DUPLICATE_ITEM => Ok(AddOutcome::Duplicate),
                _ => Err(IDENTITY_ERROR),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::keys::Algorithm;

    #[derive(Default)]
    struct FakeStore {
        seed: Option<Arc<Seed>>,
        malformed: bool,
        read_denied: bool,
        add_denied: bool,
        duplicate: bool,
        winner: Option<Arc<Seed>>,
        reads: usize,
        adds: usize,
    }

    impl IdentityStore for FakeStore {
        fn read(&mut self) -> IdentityResult<Option<PrivateKey>> {
            self.reads += 1;
            if self.read_denied {
                return Err(IDENTITY_ERROR);
            }
            if self.malformed {
                return key_from_seed(&[0; SEED_LEN - 1]).map(Some);
            }
            self.seed
                .as_deref()
                .map(|s| key_from_seed(s.as_ref()))
                .transpose()
        }

        fn add(&mut self, seed: &Arc<Seed>) -> IdentityResult<AddOutcome> {
            self.adds += 1;
            if self.add_denied {
                return Err(IDENTITY_ERROR);
            }
            if self.duplicate {
                self.seed = self.winner.take();
                return Ok(AddOutcome::Duplicate);
            }
            assert!(self.seed.is_none());
            self.seed = Some(Arc::clone(seed));
            Ok(AddOutcome::Added)
        }
    }

    fn entropy(seed: &mut [u8]) -> IdentityResult<()> {
        seed.fill(23);
        Ok(())
    }

    fn no_entropy(_: &mut [u8]) -> IdentityResult<()> {
        panic!("must not generate a seed")
    }

    fn assert_identity_error(result: IdentityResult<PrivateKey>) {
        assert_eq!(result.err(), Some("ios_ssh_identity"));
    }

    #[test]
    fn creates_once_and_reuses_the_persisted_identity() {
        let mut store = FakeStore::default();
        let first = load_or_create(&mut store, entropy).unwrap();
        let second = load_or_create(&mut store, no_entropy).unwrap();
        assert_eq!(first.algorithm(), Algorithm::Ed25519);
        assert_eq!(first.public_key(), second.public_key());
        assert_eq!((store.reads, store.adds), (2, 1));
    }

    #[test]
    fn read_failure_or_malformed_seed_does_not_generate_or_replace() {
        for mut store in [
            FakeStore {
                read_denied: true,
                ..FakeStore::default()
            },
            FakeStore {
                malformed: true,
                ..FakeStore::default()
            },
        ] {
            assert_identity_error(load_or_create(&mut store, no_entropy));
            assert_eq!((store.reads, store.adds), (1, 0));
        }
    }

    #[test]
    fn entropy_failure_does_not_persist_a_seed() {
        let mut store = FakeStore::default();
        assert_identity_error(load_or_create(&mut store, |seed| {
            seed[0] = 42;
            Err(IDENTITY_ERROR)
        }));
        assert_eq!((store.reads, store.adds), (1, 0));
    }

    #[test]
    fn add_failure_does_not_return_an_ephemeral_identity() {
        let mut store = FakeStore {
            add_denied: true,
            ..FakeStore::default()
        };
        assert_identity_error(load_or_create(&mut store, entropy));
        assert_eq!((store.reads, store.adds), (1, 1));
    }

    #[test]
    fn duplicate_uses_the_winner_without_retrying_the_add() {
        let mut store = FakeStore {
            duplicate: true,
            winner: Some(Arc::new(Seed(Zeroizing::new([91; SEED_LEN])))),
            ..FakeStore::default()
        };
        let key = load_or_create(&mut store, entropy).unwrap();
        let winner = key_from_seed(&[91; SEED_LEN]).unwrap();
        assert_eq!(key.public_key(), winner.public_key());
        assert_eq!((store.reads, store.adds), (2, 1));
    }

    #[test]
    fn duplicate_without_a_readable_winner_fails_closed() {
        let mut store = FakeStore {
            duplicate: true,
            ..FakeStore::default()
        };
        assert_identity_error(load_or_create(&mut store, entropy));
        assert_eq!((store.reads, store.adds), (2, 1));
    }
}
