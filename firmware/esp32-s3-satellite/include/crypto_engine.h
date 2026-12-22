#pragma once

#include <Arduino.h>
#include <stddef.h>
#include <stdint.h>

#include "mbedtls/ctr_drbg.h"
#include "mbedtls/ecp.h"
#include "mbedtls/entropy.h"

namespace webnut_crypto {

constexpr size_t KEY_LEN = 32;
constexpr size_t NONCE_16_LEN = 16;
constexpr size_t GCM_NONCE_LEN = 12;
constexpr size_t GCM_TAG_LEN = 16;
constexpr size_t P256_PUB_LEN = 65;   // Uncompressed SEC1: 0x04 || X(32) || Y(32)
constexpr size_t P256_SEC_LEN = 32;

struct MasterKeys {
    uint8_t k_dev_to_srv[KEY_LEN];
    uint8_t k_srv_to_dev[KEY_LEN];
    uint8_t k_revoke[KEY_LEN];

    void zeroize();
};

class EphemeralP256 {
public:
    EphemeralP256();
    ~EphemeralP256();

    EphemeralP256(const EphemeralP256&) = delete;
    EphemeralP256& operator=(const EphemeralP256&) = delete;

    bool generate();
    const uint8_t* publicKey() const { return pub_; }
    bool computeSharedSecret(const uint8_t peer_pub[P256_PUB_LEN], uint8_t out_z[P256_SEC_LEN]);

private:
    mbedtls_ecp_group grp_;
    mbedtls_mpi d_;
    mbedtls_ecp_point q_;
    uint8_t pub_[P256_PUB_LEN];
    bool ready_ = false;
};

void randomBytes(uint8_t* out, size_t len);
void secureZero(void* buf, size_t len);

String b64Encode(const uint8_t* data, size_t len);
bool b64Decode(const String& input, uint8_t* out, size_t max_out, size_t* out_len);
bool b64DecodeExact(const String& input, uint8_t* out, size_t exact_len);

bool sha256(const uint8_t* data, size_t len, uint8_t out[32]);
bool hmacSha256(const uint8_t* key, size_t key_len, const uint8_t* msg, size_t msg_len, uint8_t out[32]);
bool hkdfSha256(
    const uint8_t* ikm,
    size_t ikm_len,
    const uint8_t* salt,
    size_t salt_len,
    const uint8_t* info,
    size_t info_len,
    uint8_t* out,
    size_t out_len
);

bool aes256GcmEncrypt(
    const uint8_t key[KEY_LEN],
    const uint8_t nonce[GCM_NONCE_LEN],
    const uint8_t* aad,
    size_t aad_len,
    const uint8_t* plaintext,
    size_t plaintext_len,
    uint8_t* out_ct_and_tag
);

bool aes256GcmDecrypt(
    const uint8_t key[KEY_LEN],
    const uint8_t nonce[GCM_NONCE_LEN],
    const uint8_t* aad,
    size_t aad_len,
    const uint8_t* ct_and_tag,
    size_t ct_and_tag_len,
    uint8_t* out_plaintext
);

bool computeJoinMac(
    const String& join_token,
    const String& device_id,
    const String& node_name,
    const uint8_t client_pub[P256_PUB_LEN],
    const uint8_t client_nonce[NONCE_16_LEN],
    uint8_t out_mac[32]
);

bool deriveMasterKeys(
    const uint8_t shared_z[P256_SEC_LEN],
    const String& join_token,
    const uint8_t client_nonce[NONCE_16_LEN],
    const uint8_t server_nonce[NONCE_16_LEN],
    const String& device_id,
    MasterKeys& out_keys
);

bool openPairConfirm(
    const uint8_t k_srv_to_dev[KEY_LEN],
    const String& device_id,
    const uint8_t client_nonce[NONCE_16_LEN],
    const uint8_t server_nonce[NONCE_16_LEN],
    const String& confirm_ct_b64,
    String& out_json
);

bool openRevocationReceipt(
    const uint8_t k_revoke[KEY_LEN],
    const String& device_id,
    const uint8_t client_nonce[NONCE_16_LEN],
    const uint8_t server_nonce[NONCE_16_LEN],
    const String& ct_b64,
    String& out_json
);

class SatelliteSessionCipher {
public:
    SatelliteSessionCipher() = default;
    ~SatelliteSessionCipher();

    bool begin(
        const MasterKeys& master,
        const String& session_id,
        const uint8_t client_nonce[NONCE_16_LEN],
        const uint8_t server_nonce[NONCE_16_LEN]
    );
    void reset();
    bool isActive() const { return active_; }

    // Seals plaintext JSON into {"type":"enc","seq":N,"ct":"..."}
    bool sealFrame(const String& plaintext_json, String& out_envelope_json);

    // Validates envelope, enforces strictly increasing seq, decrypts into out_plaintext_json
    bool openFrame(const uint64_t seq, const String& ct_b64, String& out_plaintext_json);

    uint64_t lastRxSeq() const { return last_rx_seq_; }

private:
    static void buildNonce(const uint8_t prefix[4], uint64_t seq, uint8_t out_nonce[GCM_NONCE_LEN]);
    String buildAad(const char* dir, uint64_t seq) const;

    bool active_ = false;
    String session_id_;
    uint8_t sk_d2s_[KEY_LEN] = {0};
    uint8_t sk_s2d_[KEY_LEN] = {0};
    uint64_t tx_seq_ = 0;
    uint64_t last_rx_seq_ = 0;
};

}  // namespace webnut_crypto
