# Secrets and cryptography

- No credentials, API keys, private keys or tokens in code, tests, fixtures, logs or error messages. Configuration comes from the environment or a secret store.
- Tokens, IDs and nonces use a CSPRNG (`crypto.randomBytes`, `secrets`), not `Math.random`.
- No home-made crypto, no MD5 or SHA-1 for security, no ECB mode, no static IVs. TLS certificate verification is never disabled.
- Logs and analytics never record passwords, tokens or personal data.
