# Authentication and access control

- Every new route, handler or RPC checks authentication, and that the caller may act on *this* resource (object-level authorization, not just "logged in").
- IDs from the request are never trusted to scope data: look the object up through the caller's tenant or owner.
- Session cookies are `HttpOnly`, `Secure` and `SameSite`; sessions rotate on login and expire.
- State-changing requests authenticated by cookies are protected against CSRF.
- Passwords use a slow hash (bcrypt, scrypt, argon2). Secrets are compared in constant time.
