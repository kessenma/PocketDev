import Foundation
import CryptoKit
import LocalAuthentication
import Security
import React

/// P-256 signing key for approving secret requests.
///
/// On a device the private key is created inside the Secure Enclave and can only be used
/// after Face ID / Touch ID (biometryCurrentSet): it never exists in app memory, and every
/// signature needs a fresh biometric check. Enrolling a new face or finger invalidates it.
///
/// Where there is no Secure Enclave (the Simulator), the key is a normal keychain key with
/// the same biometric access control, and `secureEnclave` is reported as false.
///
/// Signatures are DER-encoded ECDSA over SHA-256 of the message
/// (`.ecdsaSignatureMessageX962SHA256`): iOS hashes the message itself.
@objc(SecureApprovalKey)
class SecureApprovalKey: NSObject {

  @objc
  static func requiresMainQueueSetup() -> Bool {
    return false
  }

  // MARK: - JS API

  /// Resolves { secureEnclave, biometry: 'faceID' | 'touchID' | 'opticID' | 'none' }.
  @objc
  func getStatus(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve([
      "secureEnclave": SecureEnclave.isAvailable,
      "biometry": SecureApprovalKey.biometryName(),
    ])
  }

  /// Resolves { publicKey: hex (65-byte uncompressed X9.63), secureEnclave }.
  /// Creating or reading the key does not prompt; only signing does.
  @objc
  func getOrCreateKey(
    _ tag: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    do {
      if let existing = try SecureApprovalKey.findKey(tag: tag, context: SecureApprovalKey.silentContext()) {
        resolve(try SecureApprovalKey.describe(existing, tag: tag))
        return
      }
      let created = try SecureApprovalKey.createKey(tag: tag)
      resolve(try SecureApprovalKey.describe(created, tag: tag))
    } catch let error as KeyError where error.code == "E_NEEDS_AUTH" {
      // A Simulator key whose reference needs authentication: use the cached public key.
      let cached = UserDefaults.standard.string(forKey: SecureApprovalKey.cacheKey(tag)) ?? ""
      resolve(["publicKey": cached, "secureEnclave": false])
    } catch let error as KeyError {
      reject(error.code, error.message, nil)
    } catch {
      reject("E_KEY", error.localizedDescription, error)
    }
  }

  /// Sign the bytes of `messageHex`. Shows Face ID with `prompt` as the reason.
  /// Rejects with E_CANCELLED when the person cancels.
  @objc
  func sign(
    _ tag: String,
    messageHex: String,
    prompt: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    guard let message = SecureApprovalKey.dataFromHex(messageHex) else {
      reject("E_ARGS", "messageHex is not valid hex", nil)
      return
    }
    let context = LAContext()
    context.localizedReason = prompt
    context.localizedCancelTitle = "Cancel"

    do {
      guard let key = try SecureApprovalKey.findKey(tag: tag, context: context) else {
        reject("E_NO_KEY", "No approval key on this phone. Pair the vault again.", nil)
        return
      }
      var cfError: Unmanaged<CFError>?
      guard let signature = SecKeyCreateSignature(
        key,
        .ecdsaSignatureMessageX962SHA256,
        message as CFData,
        &cfError
      ) as Data? else {
        let nsError = cfError?.takeRetainedValue() as Error? as NSError?
        let (code, text) = SecureApprovalKey.classify(nsError)
        reject(code, text, nsError)
        return
      }
      resolve(SecureApprovalKey.hex(signature))
    } catch let error as KeyError {
      reject(error.code, error.message, nil)
    } catch {
      reject("E_SIGN", error.localizedDescription, error)
    }
  }

  @objc
  func deleteKey(
    _ tag: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    let query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrApplicationTag as String: SecureApprovalKey.tagData(tag),
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
    ]
    let status = SecItemDelete(query as CFDictionary)
    UserDefaults.standard.removeObject(forKey: SecureApprovalKey.cacheKey(tag))
    if status == errSecSuccess || status == errSecItemNotFound {
      resolve(["deleted": status == errSecSuccess])
    } else {
      reject("E_DELETE", "Could not delete the approval key (\(status))", nil)
    }
  }

  // MARK: - Keys

  private struct KeyError: Error {
    let code: String
    let message: String
  }

  private static func tagData(_ tag: String) -> Data {
    return tag.data(using: .utf8) ?? Data()
  }

  /// Public key cache, for keychain keys whose reference can't be read without a prompt.
  private static func cacheKey(_ tag: String) -> String {
    return "SecureApprovalKey.publicKey.\(tag)"
  }

  /// A context that fails instead of prompting.
  private static func silentContext() -> LAContext {
    let context = LAContext()
    context.interactionNotAllowed = true
    return context
  }

  private static func findKey(tag: String, context: LAContext) throws -> SecKey? {
    let query: [String: Any] = [
      kSecClass as String: kSecClassKey,
      kSecAttrApplicationTag as String: tagData(tag),
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeyClass as String: kSecAttrKeyClassPrivate,
      kSecReturnRef as String: true,
      kSecUseAuthenticationContext as String: context,
    ]
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    switch status {
    case errSecSuccess:
      guard let item else { return nil }
      return (item as! SecKey)
    case errSecItemNotFound:
      return nil
    case errSecInteractionNotAllowed:
      // The key exists but reading its reference needs authentication (Simulator keys).
      if UserDefaults.standard.string(forKey: cacheKey(tag)) != nil {
        throw KeyError(code: "E_NEEDS_AUTH", message: "needs authentication")
      }
      return nil
    default:
      throw KeyError(code: "E_KEY", message: "Keychain lookup failed (\(status))")
    }
  }

  private static func createKey(tag: String) throws -> SecKey {
    let useSecureEnclave = SecureEnclave.isAvailable
    var flags: SecAccessControlCreateFlags = [.biometryCurrentSet]
    if useSecureEnclave { flags.insert(.privateKeyUsage) }

    var aclError: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(
      kCFAllocatorDefault,
      kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
      flags,
      &aclError
    ) else {
      throw KeyError(code: "E_KEY", message: "Could not create the access control")
    }

    var attributes: [String: Any] = [
      kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
      kSecAttrKeySizeInBits as String: 256,
      kSecPrivateKeyAttrs as String: [
        kSecAttrIsPermanent as String: true,
        kSecAttrApplicationTag as String: tagData(tag),
        kSecAttrAccessControl as String: access,
      ] as [String: Any],
    ]
    if useSecureEnclave {
      attributes[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave
    }

    var error: Unmanaged<CFError>?
    guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else {
      let nsError = error?.takeRetainedValue() as Error? as NSError?
      if biometryName() == "none" {
        throw KeyError(
          code: "E_BIOMETRY_UNAVAILABLE",
          message: "Set up Face ID or Touch ID on this phone to approve secret requests."
        )
      }
      throw KeyError(code: "E_KEY", message: nsError?.localizedDescription ?? "Could not create the approval key")
    }
    return key
  }

  private static func describe(_ privateKey: SecKey, tag: String) throws -> [String: Any] {
    guard let publicKey = SecKeyCopyPublicKey(privateKey) else {
      throw KeyError(code: "E_KEY", message: "Could not read the public key")
    }
    var error: Unmanaged<CFError>?
    guard let raw = SecKeyCopyExternalRepresentation(publicKey, &error) as Data? else {
      throw KeyError(code: "E_KEY", message: "Could not export the public key")
    }
    let attributes = SecKeyCopyAttributes(privateKey) as? [String: Any]
    let token = attributes?[kSecAttrTokenID as String] as? String
    let inSecureEnclave = token == (kSecAttrTokenIDSecureEnclave as String)
    let publicHex = hex(raw)
    UserDefaults.standard.set(publicHex, forKey: cacheKey(tag))
    return ["publicKey": publicHex, "secureEnclave": inSecureEnclave]
  }

  // MARK: - Helpers

  private static func biometryName() -> String {
    let context = LAContext()
    var error: NSError?
    _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
    if context.biometryType == .faceID { return "faceID" }
    if context.biometryType == .touchID { return "touchID" }
    if #available(iOS 17.0, *), context.biometryType == .opticID { return "opticID" }
    return "none"
  }

  private static func classify(_ error: NSError?) -> (String, String) {
    guard let error else { return ("E_SIGN", "Signing failed") }
    if error.domain == LAErrorDomain {
      switch LAError.Code(rawValue: error.code) {
      case .userCancel, .systemCancel, .appCancel, .userFallback:
        return ("E_CANCELLED", "Cancelled")
      case .biometryLockout:
        return ("E_BIOMETRY_LOCKOUT", "Face ID is locked. Unlock the phone with its passcode, then try again.")
      case .biometryNotEnrolled, .biometryNotAvailable:
        return ("E_BIOMETRY_UNAVAILABLE", "Set up Face ID or Touch ID on this phone to approve secret requests.")
      default:
        break
      }
    }
    if error.domain == NSOSStatusErrorDomain && error.code == Int(errSecUserCanceled) {
      return ("E_CANCELLED", "Cancelled")
    }
    if error.domain == NSOSStatusErrorDomain && error.code == Int(errSecItemNotFound) {
      return ("E_NO_KEY", "The approval key is gone (Face ID changed?). Pair the vault again.")
    }
    return ("E_SIGN", error.localizedDescription)
  }

  private static func hex(_ data: Data) -> String {
    return data.map { String(format: "%02x", $0) }.joined()
  }

  private static func dataFromHex(_ hex: String) -> Data? {
    guard hex.count % 2 == 0 else { return nil }
    var data = Data(capacity: hex.count / 2)
    var index = hex.startIndex
    while index < hex.endIndex {
      let next = hex.index(index, offsetBy: 2)
      guard let byte = UInt8(hex[index..<next], radix: 16) else { return nil }
      data.append(byte)
      index = next
    }
    return data
  }
}
