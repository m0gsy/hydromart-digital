# Sourced by sweep.sh. F-010: the header the scheduler proves itself with, as every service does
# (packages/platform/src/http/service-identity.ts): v1.<caller>.<expires>.<HMAC-SHA256>.
#
# This image has no openssl and installing one would need the network at every start, so the HMAC is
# written out: sha256(key^opad . sha256(key^ipad . message)). It stays this short because a key is
# exactly 64 hex characters, one whole block, and so never has to be padded or hashed first.
# sweep.test.sh compares it with Node's.

# hmac_sha256 <64 hex characters> <message>
hmac_sha256() {
  rest="$({
    printf '%s' "$1" | tr '0123456789abcdef' '\006\007\004\005\002\003\000\001\016\017\127\124\125\122\123\120'
    printf '%s' "$2"
  } | sha256sum | cut -c1-64)"
  # The inner hash goes into the outer one as bytes: \ooo for each pair of hex digits.
  bytes=''
  while [ -n "$rest" ]; do
    tail="${rest#??}"
    byte="$((0x${rest%"$tail"}))"
    bytes="$bytes\\$((byte / 64))$((byte / 8 % 8))$((byte % 8))"
    rest="$tail"
  done
  {
    printf '%s' "$1" | tr '0123456789abcdef' '\154\155\156\157\150\151\152\153\144\145\075\076\077\070\071\072'
    # shellcheck disable=SC2059 # the format IS the bytes
    printf "$bytes"
  } | sha256sum | cut -c1-64
}

# internal_key <host:port> <path>: the x-internal-key value for one POST to that service
internal_key() {
  callee="${1%%:*}"
  key="$(printf '%s' "${SERVICE_KEYS_OUT:-}" | tr ',' '\n' | sed -n "s/^$callee=//p")"
  if [ -z "$key" ]; then
    printf '%s' "$INTERNAL_SERVICE_KEY"
    return 0
  fi
  expires="$(($(date +%s) + 300))"
  printf 'v1.%s.%s.%s' "$SERVICE_NAME" "$expires" \
    "$(hmac_sha256 "$key" "$(printf 'v1\n%s\n%s\n%s\nPOST\n%s' "$SERVICE_NAME" "$callee" "$expires" "$2")")"
}
