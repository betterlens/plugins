# BetterLens plugins

Two independent server plugins for Better Auth. Install either one or use both together.

| Package | What it does | Storage |
| --- | --- | --- |
| [@betterlens/connector](packages/connector/README.md) | Lets BetterLens request read-only views of your Better Auth project | No schema changes |
| [@betterlens/billing](packages/billing/README.md) | Monthly subscriptions, permanent credit packs and annual account licenses | Only the enabled billing features |

## Quick start

To display billing data in BetterLens, install both plugins in your Better Auth app.

```sh
bun add @betterlens/connector @betterlens/billing stripe@23
```

For an annual license, save the [example catalog](packages/billing/examples/licenses.toml) as `billing.toml` and replace the sample IDs. Configure [Stripe](packages/billing/docs/providers.md#stripe) and generate a dedicated [connector key](packages/connector/README.md#connect-a-project).

```ts
import { betterAuth } from "better-auth";
import { connector } from "@betterlens/connector";
import { billing } from "@betterlens/billing";
import catalog from "./billing.toml";
import { database } from "./database.js";
import { stripe } from "./stripe.js";

export const payments = billing({ catalog, providers: { stripe } });
export const auth = betterAuth({
  database,
  plugins: [
    connector({ apiKey: Bun.env.BETTERLENS_API_KEY!, billing: true }),
    payments,
  ],
});
```

Run [database migrations](packages/billing/docs/providers.md#database) and configure the [Stripe webhook](packages/billing/docs/providers.md#stripe-webhook). After [checkout](packages/billing/docs/licenses.md#buy-read-and-renew), read the license with `await payments.licenses.get(userId)`.

Billing runs inside your application and needs no BetterLens account. It leaves Better Auth profiles and sessions unchanged. The connector shares [read-only billing views](packages/connector/README.md#billing) only when you enable `billing: true`.

## Development

Use Bun from the repository root. Tests create disposable databases and simulate payments. The PostgreSQL suite uses Docker Compose on loopback. The package check installs the packed artifacts into a temporary consumer.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run test:postgres
bun run test:package
```

## License

[MIT](LICENSE) © 2026 Quandelia
