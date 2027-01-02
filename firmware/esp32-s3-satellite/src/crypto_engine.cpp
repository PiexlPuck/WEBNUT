#include "crypto_engine.h"

#include <ArduinoJson.h>
#include <esp_system.h>
#include <stdlib.h>
#include <string.h>
#include <vector>

#include "config.h"
#include "mbedtls/base64.h"
#include "mbedtls/ecdh.h"
#include "mbedtls/gcm.h"
#include "mbedtls/md.h"
#include "mbedtls/platform_util.h"
#include "mbedtls/sha256.h"

namespace webnut_crypto {

namespace {

int espHardwareRng(void* /*ctx*/, unsigned char* output, size_t len) {
    esp_fill_random(output, len);
    return 0;
}

void writeU64BE(uint8_t out[8], uint64_t value) {
    for (int i = 7; i >= 0; --i) {
        out[i] = static_cast<uint8_t>(value & 0xFF);
        value >>= 8;
    }
}

bool appendBytes(std::vector<uint8_t>& buf, const void* data, size_t len) {
    if (len == 0) return true;
    const auto* ptr = static_cast<const uint8_t*>(data);
    buf.insert(buf.end(), ptr, ptr + len);
    return true;
}

bool appendCStr(std::vector<uint8_t>& buf, const char* str) {
    return appendBytes(buf, str, strlen(str));
}

bool appendString(std::vector<uint8_t>& buf, const String& str) {
    return appendBytes(buf, str.c_str(), str.length());
}

}  // namespace

void MasterKeys::zeroize() {
    secureZero(k_dev_to_srv, sizeof(k_dev_to_srv));
    secureZero(k_srv_to_dev, sizeof(k_srv_to_dev));
    secureZero(k_revoke, sizeof(k_revoke));
}

void randomBytes(uint8_t* out, size_t len) {
    esp_fill_random(out, len);
}

void secureZero(void* buf, size_t len) {
    mbedtls_platform_zeroize(buf, len);
}

EphemeralP256::EphemeralP256() {
    mbedtls_ecp_group_init(&grp_);
    mbedtls_mpi_init(&d_);
    mbedtls_ecp_point_init(&q_);
    memset(pub_, 0, sizeof(pub_));
}

EphemeralP256::~EphemeralP256() {
    mbedtls_ecp_point_free(&q_);
    mbedtls_mpi_free(&d_);
    mbedtls_ecp_group_free(&grp_);
    secureZero(pub_, sizeof(pub_));
}

bool EphemeralP256::generate() {
    if (mbedtls_ecp_group_load(&grp_, MBEDTLS_ECP_DP_SECP256R1) != 0) {
        return false;
    }
    if (mbedtls_ecdh_gen_public(&grp_, &d_, &q_, espHardwareRng, nullptr) != 0) {
        return false;
    }
    size_t olen = 0;
    if (mbedtls_ecp_point_write_binary(
            &grp_, &q_, MBEDTLS_ECP_PF_UNCOMPRESSED, &olen, pub_, sizeof(pub_)) != 0) {
        return false;
    }
    ready_ = (olen == P256_PUB_LEN && pub_[0] == 0x04);
    return ready_;
}

bool EphemeralP256::computeSharedSecret(
    const uint8_t peer_pub[P256_PUB_LEN], uint8_t out_z[P256_SEC_LEN]
) {
    if (!ready_ || peer_pub[0] != 0x04) {
        return false;
    }
    mbedtls_ecp_point qp;
    mbedtls_mpi z;
    mbedtls_ecp_point_init(&qp);
    mbedtls_mpi_init(&z);

    bool ok = false;
    if (mbedtls_ecp_point_read_binary(&grp_, &qp, peer_pub, P256_PUB_LEN) == 0 &&
        mbedtls_ecp_check_pubkey(&grp_, &qp) == 0 &&
        mbedtls_ecdh_compute_shared(&grp_, &z, &qp, &d_, espHardwareRng, nullptr) == 0 &&
        mbedtls_mpi_write_binary(&z, out_z, P256_SEC_LEN) == 0) {
        ok = true;
    }

    mbedtls_mpi_free(&z);
    mbedtls_ecp_point_free(&qp);
    return ok;
}

String b64Encode(const uint8_t* data, size_t len) {
    size_t cap = ((len + 2) / 3) * 4 + 1;
    std::vector<unsigned char> buf(cap, 0);
    size_t olen = 0;
    if (mbedtls_base64_encode(buf.data(), buf.size(), &olen, data, len) != 0) {
        return "";
    }
    buf[olen] = '\0';
    return String(reinterpret_cast<const char*>(buf.data()));
}

bool b64Decode(const String& input, uint8_t* out, size_t max_out, size_t* out_len) {
    size_t olen = 0;
    int rc = mbedtls_base64_decode(
        out,
        max_out,
        &olen,
        reinterpret_cast<const unsigned char*>(input.c_str()),
        input.length()
    );
    if (rc != 0) return false;
    if (out_len) *out_len = olen;
    return true;
}

bool b64DecodeExact(const String& input, uint8_t* out, size_t exact_len) {
    size_t olen = 0;
    return b64Decode(input, out, exact_len, &olen) && (olen == exact_len);
}

bool sha256(const uint8_t* data, size_t len, uint8_t out[32]) {
    const mbedtls_md_info_t* info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (!info) return false;
    return mbedtls_md(info, data, len, out) == 0;
}

bool hmacSha256(
    const uint8_t* key, size_t key_len, const uint8_t* msg, size_t msg_len, uint8_t out[32]
) {
    const mbedtls_md_info_t* info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (!info) return false;
    return mbedtls_md_hmac(info, key, key_len, msg, msg_len, out) == 0;
}

// Direct RFC 5869 HKDF-SHA256 over mbedtls_md_hmac (works even when MBEDTLS_HKDF_C is disabled)
bool hkdfSha256(
    const uint8_t* ikm,
    size_t ikm_len,
    const uint8_t* salt,
    size_t salt_len,
    const uint8_t* info,
    size_t info_len,
    uint8_t* out,
    size_t out_len
) {
    constexpr size_t HASH_LEN = 32;
    if (out_len == 0 || out_len > 255 * HASH_LEN) return false;

    uint8_t zero_salt[HASH_LEN] = {0};
    const uint8_t* actual_salt = (salt && salt_len > 0) ? salt : zero_salt;
    size_t actual_salt_len = (salt && salt_len > 0) ? salt_len : HASH_LEN;

    // Extract: PRK = HMAC-SHA256(salt, IKM)
    uint8_t prk[HASH_LEN];
    if (!hmacSha256(actual_salt, actual_salt_len, ikm, ikm_len, prk)) {
        return false;
    }

    // Expand
    uint8_t prev_t[HASH_LEN];
    size_t prev_len = 0;
    size_t written = 0;
    uint8_t counter = 1;
    std::vector<uint8_t> block;
    block.reserve(HASH_LEN + info_len + 1);

    bool ok = true;
    while (written < out_len) {
        block.clear();
        if (prev_len > 0) appendBytes(block, prev_t, prev_len);
        if (info && info_len > 0) appendBytes(block, info, info_len);
        block.push_back(counter);

        uint8_t cur_t[HASH_LEN];
        if (!hmacSha256(prk, HASH_LEN, block.data(), block.size(), cur_t)) {
            ok = false;
            break;
        }
        size_t take = min(HASH_LEN, out_len - written);
        memcpy(out + written, cur_t, take);
        memcpy(prev_t, cur_t, HASH_LEN);
        prev_len = HASH_LEN;
        written += take;
        counter++;
    }

    secureZero(prk, sizeof(prk));
    secureZero(prev_t, sizeof(prev_t));
    return ok;
}

bool aes256GcmEncrypt(
    const uint8_t key[KEY_LEN],
    const uint8_t nonce[GCM_NONCE_LEN],
    const uint8_t* aad,
    size_t aad_len,
    const uint8_t* plaintext,
    size_t plaintext_len,
    uint8_t* out_ct_and_tag
) {
    mbedtls_gcm_context ctx;
    mbedtls_gcm_init(&ctx);
    bool ok = false;
    if (mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, key, 256) == 0 &&
        mbedtls_gcm_crypt_and_tag(
            &ctx,
            MBEDTLS_GCM_ENCRYPT,
            plaintext_len,
            nonce,
            GCM_NONCE_LEN,
            aad,
            aad_len,
            plaintext,
            out_ct_and_tag,
            GCM_TAG_LEN,
            out_ct_and_tag + plaintext_len) == 0) {
        ok = true;
    }
    mbedtls_gcm_free(&ctx);
    return ok;
}

bool aes256GcmDecrypt(
    const uint8_t key[KEY_LEN],
    const uint8_t nonce[GCM_NONCE_LEN],
    const uint8_t* aad,
    size_t aad_len,
    const uint8_t* ct_and_tag,
    size_t ct_and_tag_len,
    uint8_t* out_plaintext
) {
    if (ct_and_tag_len < GCM_TAG_LEN) return false;
    size_t ct_len = ct_and_tag_len - GCM_TAG_LEN;
    const uint8_t* tag = ct_and_tag + ct_len;

    mbedtls_gcm_context ctx;
    mbedtls_gcm_init(&ctx);
    bool ok = false;
    if (mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, key, 256) == 0 &&
        mbedtls_gcm_auth_decrypt(
            &ctx,
            ct_len,
            nonce,
            GCM_NONCE_LEN,
            aad,
            aad_len,
            tag,
            GCM_TAG_LEN,
            ct_and_tag,
            out_plaintext) == 0) {
        ok = true;
    }
    mbedtls_gcm_free(&ctx);
    return ok;
}

bool computeJoinMac(
    const String& join_token,
    const String& device_id,
    const String& node_name,
    const uint8_t client_pub[P256_PUB_LEN],
    const uint8_t client_nonce[NONCE_16_LEN],
    uint8_t out_mac[32]
) {
    std::vector<uint8_t> msg;
    msg.reserve(256);
    appendCStr(msg, webnut_cfg::JOIN_MAC_PREFIX);
    appendString(msg, device_id);
    msg.push_back('|');
    appendString(msg, node_name);
    msg.push_back('|');
    appendBytes(msg, client_pub, P256_PUB_LEN);
    appendBytes(msg, client_nonce, NONCE_16_LEN);

    return hmacSha256(
        reinterpret_cast<const uint8_t*>(join_token.c_str()),
        join_token.length(),
        msg.data(),
        msg.size(),
        out_mac
    );
}

bool deriveMasterKeys(
    const uint8_t shared_z[P256_SEC_LEN],
    const String& join_token,
    const uint8_t client_nonce[NONCE_16_LEN],
    const uint8_t server_nonce[NONCE_16_LEN],
    const String& device_id,
    MasterKeys& out_keys
) {
    uint8_t token_hash[32];
    if (!sha256(
            reinterpret_cast<const uint8_t*>(join_token.c_str()),
            join_token.length(),
            token_hash)) {
        return false;
    }

    uint8_t ikm[64];
    memcpy(ikm, shared_z, P256_SEC_LEN);
    memcpy(ikm + P256_SEC_LEN, token_hash, 32);

    uint8_t salt[32];
    memcpy(salt, client_nonce, NONCE_16_LEN);
    memcpy(salt + NONCE_16_LEN, server_nonce, NONCE_16_LEN);

    auto deriveOne = [&](const char* prefix, uint8_t out_key[KEY_LEN]) -> bool {
        std::vector<uint8_t> info;
        appendCStr(info, prefix);
        appendString(info, device_id);
        return hkdfSha256(ikm, sizeof(ikm), salt, sizeof(salt), info.data(), info.size(), out_key, KEY_LEN);
    };

    bool ok = deriveOne(webnut_cfg::MASTER_D2S_PREFIX, out_keys.k_dev_to_srv) &&
              deriveOne(webnut_cfg::MASTER_S2D_PREFIX, out_keys.k_srv_to_dev) &&
              deriveOne(webnut_cfg::MASTER_REV_PREFIX, out_keys.k_revoke);

    secureZero(token_hash, sizeof(token_hash));
    secureZero(ikm, sizeof(ikm));
    if (!ok) out_keys.zeroize();
    return ok;
}

static bool decryptTaggedBlob(
    const uint8_t key[KEY_LEN],
    const uint8_t nonce_prefix[4],
    const char* aad_prefix,
    const String& device_id,
    const uint8_t client_nonce[NONCE_16_LEN],
    const uint8_t server_nonce[NONCE_16_LEN],
    const String& ct_b64,
    String& out_json
) {
    uint8_t nonce[GCM_NONCE_LEN];
    memcpy(nonce, nonce_prefix, 4);
    memcpy(nonce + 4, server_nonce, 8);

    std::vector<uint8_t> aad;
    appendCStr(aad, aad_prefix);
    appendString(aad, device_id);
    aad.push_back('|');
    appendBytes(aad, client_nonce, NONCE_16_LEN);
    appendBytes(aad, server_nonce, NONCE_16_LEN);

    size_t max_raw = ((ct_b64.length() + 3) / 4) * 3 + 4;
    std::vector<uint8_t> raw(max_raw, 0);
    size_t raw_len = 0;
    if (!b64Decode(ct_b64, raw.data(), raw.size(), &raw_len) || raw_len < GCM_TAG_LEN) {
        return false;
    }

    size_t pt_len = raw_len - GCM_TAG_LEN;
    std::vector<uint8_t> pt(pt_len + 1, 0);
    if (!aes256GcmDecrypt(key, nonce, aad.data(), aad.size(), raw.data(), raw_len, pt.data())) {
        return false;
    }
    pt[pt_len] = '\0';
    out_json = String(reinterpret_cast<const char*>(pt.data()));
    return true;
}

bool openPairConfirm(
    const uint8_t k_srv_to_dev[KEY_LEN],
    const String& device_id,
    const uint8_t client_nonce[NONCE_16_LEN],
    const uint8_t server_nonce[NONCE_16_LEN],
    const String& confirm_ct_b64,
    String& out_json
) {
    return decryptTaggedBlob(
        k_srv_to_dev,
        webnut_cfg::PAIR_NONCE_PREFIX,
        webnut_cfg::PAIR_CONFIRM_PREFIX,
        device_id,
        client_nonce,
        server_nonce,
        confirm_ct_b64,
        out_json
    );
}

bool openRevocationReceipt(
    const uint8_t k_revoke[KEY_LEN],
    const String& device_id,
    const uint8_t client_nonce[NONCE_16_LEN],
    const uint8_t server_nonce[NONCE_16_LEN],
    const String& ct_b64,
    String& out_json
) {
    return decryptTaggedBlob(
        k_revoke,
        webnut_cfg::REVOKE_NONCE_PREFIX,
        webnut_cfg::REVOKE_AAD_PREFIX,
        device_id,
        client_nonce,
        server_nonce,
        ct_b64,
        out_json
    );
}

SatelliteSessionCipher::~SatelliteSessionCipher() {
    reset();
}

void SatelliteSessionCipher::reset() {
    secureZero(sk_d2s_, sizeof(sk_d2s_));
    secureZero(sk_s2d_, sizeof(sk_s2d_));
    session_id_ = "";
    tx_seq_ = 0;
    last_rx_seq_ = 0;
    active_ = false;
}

bool SatelliteSessionCipher::begin(
    const MasterKeys& master,
    const String& session_id,
    const uint8_t client_nonce[NONCE_16_LEN],
    const uint8_t server_nonce[NONCE_16_LEN]
) {
    reset();
    uint8_t salt[32];
    memcpy(salt, client_nonce, NONCE_16_LEN);
    memcpy(salt + NONCE_16_LEN, server_nonce, NONCE_16_LEN);

    std::vector<uint8_t> info_d2s;
    appendCStr(info_d2s, webnut_cfg::SESS_D2S_PREFIX);
    appendString(info_d2s, session_id);

    std::vector<uint8_t> info_s2d;
    appendCStr(info_s2d, webnut_cfg::SESS_S2D_PREFIX);
    appendString(info_s2d, session_id);

    if (!hkdfSha256(
            master.k_dev_to_srv, KEY_LEN, salt, sizeof(salt),
            info_d2s.data(), info_d2s.size(), sk_d2s_, KEY_LEN) ||
        !hkdfSha256(
            master.k_srv_to_dev, KEY_LEN, salt, sizeof(salt),
            info_s2d.data(), info_s2d.size(), sk_s2d_, KEY_LEN)) {
        reset();
        return false;
    }

    session_id_ = session_id;
    tx_seq_ = 0;
    last_rx_seq_ = 0;
    active_ = true;
    return true;
}

void SatelliteSessionCipher::buildNonce(
    const uint8_t prefix[4], uint64_t seq, uint8_t out_nonce[GCM_NONCE_LEN]
) {
    memcpy(out_nonce, prefix, 4);
    writeU64BE(out_nonce + 4, seq);
}

String SatelliteSessionCipher::buildAad(const char* dir, uint64_t seq) const {
    String aad;
    aad.reserve(64);
    aad += webnut_cfg::FRAME_AAD_PREFIX;
    aad += session_id_;
    aad += '|';
    aad += dir;
    aad += '|';
    aad += String(static_cast<unsigned long long>(seq));
    return aad;
}

bool SatelliteSessionCipher::sealFrame(const String& plaintext_json, String& out_envelope_json) {
    if (!active_) return false;
    uint64_t seq = tx_seq_ + 1;

    uint8_t nonce[GCM_NONCE_LEN];
    buildNonce(webnut_cfg::D2S_NONCE_PREFIX, seq, nonce);
    String aad = buildAad("d2s", seq);

    size_t pt_len = plaintext_json.length();
    std::vector<uint8_t> ct(pt_len + GCM_TAG_LEN, 0);
    if (!aes256GcmEncrypt(
            sk_d2s_,
            nonce,
            reinterpret_cast<const uint8_t*>(aad.c_str()),
            aad.length(),
            reinterpret_cast<const uint8_t*>(plaintext_json.c_str()),
            pt_len,
            ct.data())) {
        return false;
    }

    tx_seq_ = seq;
    String ct_b64 = b64Encode(ct.data(), ct.size());

    JsonDocument doc;
    doc["type"] = "enc";
    doc["seq"] = seq;
    doc["ct"] = ct_b64;
    out_envelope_json = "";
    serializeJson(doc, out_envelope_json);
    return true;
}

bool SatelliteSessionCipher::openFrame(
    const uint64_t seq, const String& ct_b64, String& out_plaintext_json
) {
    if (!active_ || seq <= last_rx_seq_ || ct_b64.isEmpty()) {
        return false;
    }
    uint8_t nonce[GCM_NONCE_LEN];
    buildNonce(webnut_cfg::S2D_NONCE_PREFIX, seq, nonce);
    String aad = buildAad("s2d", seq);

    size_t max_raw = ((ct_b64.length() + 3) / 4) * 3 + 4;
    std::vector<uint8_t> raw(max_raw, 0);
    size_t raw_len = 0;
    if (!b64Decode(ct_b64, raw.data(), raw.size(), &raw_len) || raw_len < GCM_TAG_LEN) {
        return false;
    }

    size_t pt_len = raw_len - GCM_TAG_LEN;
    std::vector<uint8_t> pt(pt_len + 1, 0);
    if (!aes256GcmDecrypt(
            sk_s2d_,
            nonce,
            reinterpret_cast<const uint8_t*>(aad.c_str()),
            aad.length(),
            raw.data(),
            raw_len,
            pt.data())) {
        return false;
    }

    last_rx_seq_ = seq;
    pt[pt_len] = '\0';
    out_plaintext_json = String(reinterpret_cast<const char*>(pt.data()));
    return true;
}

}  // namespace webnut_crypto
