# BetterLens plugins

Independent server plugins for Better Auth. Install only the packages your application needs. All three are tested with Bun 1.3.14 and Better Auth 1.7.30.

| Package | What it does | Storage |
| --- | --- | --- |
| [@betterlens/connector](packages/connector/README.md) | Lets BetterLens request read-only views of your Better Auth project | No schema changes |
| [@betterlens/billing](packages/billing/README.md) | Account plans, permanent credit packs and recurring device licenses | Only the enabled billing features |
| [@betterlens/waitlist](packages/waitlist/README.md) | Public email registration with per-IP and per-instance limits | One waitlist table |

## Install

Choose the plugins you need in your Better Auth service. Each package works on its own.

```sh
bun add @betterlens/connector
bun add @betterlens/billing
bun add @betterlens/waitlist
```

Keep connector keys and payment credentials on the server. Review the [security policy](SECURITY.md) before reporting a security issue.

## Waitlist

Install `@betterlens/waitlist`, add `waitlist()` to your Better Auth plugins and run the usual migrations. The [waitlist guide](packages/waitlist/README.md) covers the signup form and limits. Connector 0.3 detects the plugin automatically. Set `waitlist: false` in the connector to keep emails and counts private.

## Billing and connector

To display billing data in BetterLens, install the connector and billing plugins in your Better Auth app.

```sh
bun add @betterlens/connector @betterlens/billing stripe@23
```

For a recurring device license, save the [example catalog](packages/billing/examples/licenses.toml) as `billing.toml` and replace the sample IDs. Configure [Stripe](packages/billing/docs/providers.md#stripe) and generate a dedicated [connector key](packages/connector/README.md#connect-a-project).

```ts
import { betterAuth } from "better-auth";
import { connector } from "@betterlens/connector";
import { billing } from "@betterlens/billing";
import catalog from "./billing.toml";
import { database } from "./database.js";
import { stripe } from "./stripe.js";

export const payments = billing({
  catalog,
  providers: { stripe },
  licenses: { product: "desktop-app", privateKey: Bun.env.LICENSE_PRIVATE_KEY! },
});
export const auth = betterAuth({
  database,
  plugins: [
    connector({ apiKey: process.env.BETTERLENS_CONNECTOR_KEY! }),
    payments,
  ],
});
```

Run [database migrations](packages/billing/docs/providers.md#database) and configure the [Stripe webhook](packages/billing/docs/providers.md#stripe-webhook). After [checkout](packages/billing/docs/licenses.md#buy-and-manage), use `await payments.licenses.list(session.user.id)` on the server with a verified Better Auth session. The response includes activation codes and belongs only to that customer.

Billing runs inside your application and needs no BetterLens account. It leaves Better Auth profiles and sessions unchanged. The connector shares [read-only billing views](packages/connector/README.md#billing) automatically from version 0.3. Set `billing: false` to hide them.

## Development

Use Bun from the repository root. Tests create disposable databases and simulate payments. The PostgreSQL suite uses Docker Compose on loopback. The package check installs the packed artifacts into a temporary consumer without publishing them.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run test:postgres
bun run test:package
```

## Releases

Update the version of each changed package and record it in the [changelog](CHANGELOG.md). Tag a reviewed commit on `production` as `vX.Y.Z`. CI tests all archives and stages each unpublished package version on npm. Approve the staged packages on npm with 2FA before publishing the GitHub release.

To try the same archives locally, run `bun run test:package artifacts` at the repository root and install the desired `.tgz` files from `artifacts/` in a consumer project.

## License

[MIT](LICENSE) © 2026 Quandelia
