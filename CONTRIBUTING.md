# Contributing

1. `npm ci --ignore-scripts && npm test`. Every test runs on this machine (a 127.0.0.1 HyperDHT testnet and a mock
   MSB); none touches the internet or a real chain.
2. Keep changes small and add a test for each behaviour change, especially in payments (`src/subscription.mjs`,
   `src/app.mjs`), the exit policy (`src/policy.mjs`) and file handling (`src/store.mjs`).
3. New dependencies need a good reason: TracVPN handles money and keys.
4. Security problems: see SECURITY.md, not public issues.
