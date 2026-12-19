import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import root from "../package.json" with { type: "json" };
import billing from "../packages/billing/package.json" with { type: "json" };
import connector from "../packages/connector/package.json" with { type: "json" };

const dir = mkdtempSync(join(tmpdir(), "betterlens-consumer-"));
function run(args: string[], cwd = dir) {
  const result = Bun.spawnSync(["bun", "--no-env-file", ...args], {
    cwd,
    stderr: "inherit",
    stdout: "inherit",
  });
  if (result.exitCode !== 0) throw new Error("Failed to run bun " + args.join(" "));
}
function pack(name: string) {
  run(["pm", "pack", "--destination", dir], join(process.cwd(), "packages", name));
  const file = readdirSync(dir).find((f) => f.includes(name) && f.endsWith(".tgz"));
  if (!file) throw new Error("Missing packaged " + name);
  return "file:./" + file;
}
const dev = root.devDependencies;
const dependencies: Record<string, string> = {
  "better-auth": dev["better-auth"],
  "@types/bun": dev["@types/bun"],
  typescript: dev.typescript,
};

function check(source: string) {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "consumer", type: "module", private: true, dependencies }),
  );
  writeFileSync(join(dir, "consumer.ts"), source);
  run(["install", "--ignore-scripts"]);
  run([
    "run",
    "tsc",
    "--noEmit",
    "--strict",
    "--types",
    "bun",
    "--allowArbitraryExtensions",
    "--module",
    "NodeNext",
    "--target",
    "esnext",
    "consumer.ts",
  ]);
  run(["run", "consumer.ts"]);
}

const setup = `
  import { deepStrictEqual } from "node:assert";
  import { Database } from "bun:sqlite";
  import { betterAuth } from "better-auth";
  import { getMigrations } from "better-auth/db/migration";
  const db=new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  function checkTables(...expected: string[]) {
    const tables=db.query<{name:string},[]>("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    deepStrictEqual(tables.map(t=>t.name), ["account","session","user","verification",...expected].sort());
  }
  const config={database:db,baseURL:"http://localhost:3000",secret:"local-only-betterlens-consumer-1234",telemetry:{enabled:false},emailAndPassword:{enabled:true}};
`;
try {
  dependencies[connector.name] = pack("connector");
  check(
    setup +
      `
    import {connector} from "@betterlens/connector";
    const options={...config,plugins:[connector({apiKey:"local-only-betterlens-connector-1234"})]};
    await (await getMigrations(options)).runMigrations();
    const auth=betterAuth(options);
    checkTables();
    const result=await auth.handler(new Request("http://localhost:3000/api/auth/betterlens/features"));
    if(result.status!==401)throw Error("Unprotected connector");
    db.close();`,
  );
  console.log("Connector without billing passed");
  dependencies[billing.name] = pack("billing");
  check(
    setup +
      `
    import {billing} from "@betterlens/billing";
    import {InferServerPlugin} from "better-auth/client/plugins";
    import {createAuthClient} from "better-auth/client";
    const plugin=billing({credits:{idempotencyHours:48},catalog:{subscriptions:{pro:{credits:100,revenuecat:{ios:"monthly",android:"monthly"}}}}, providers:{
      revenuecat:{entitlement:"paid",apiKey:"test",environment:"SANDBOX",webhookToken:"local-only-betterlens-webhook-1234"}}});
    const options={...config,plugins:[plugin] as [typeof plugin]};
    await (await getMigrations(options)).runMigrations();
    checkTables("billingAccounts","billingWallets","billingUsage","billingCreditPayments");
    const auth=betterAuth(options);
    const client=createAuthClient({plugins:[InferServerPlugin<typeof auth,"betterlens-billing">()]});
    const signup=await auth.api.signUpEmail({body:{email:"demo@example.org",name:"Demo",password:"local-only"},returnHeaders:true});
    const headers=new Headers({cookie:signup.headers.get("set-cookie")!.split(";")[0]!});
    const {user}=(await auth.api.getSession({headers}))!;
    if("plan" in user)throw Error("Billing modified the Better Auth profile");
    const subscription=await auth.api.getSubscription({headers});
    const plan:"pro"|"free"=subscription.plan;
    // @ts-expect-error Only the configured plan names are valid.
    const other:"gold"=subscription.plan;
    const clientPlan=async ():Promise<"pro"|"free"|undefined> => (await client.billing.subscription()).data?.plan;
    await plugin.credits.purchase(user.id,"test-pack",10);
    if(plan!=="free" || (await plugin.credits.reserve(user.id,Bun.randomUUIDv7(),4)).available!==6)throw Error("Wallet failed");
    if(!(await Bun.file("node_modules/.bin/billing-verify").exists()))throw Error("Missing verification command");
    db.close();`,
  );
  if (existsSync(join(dir, "node_modules/stripe"))) throw Error("Unrequested Stripe SDK");
  console.log("Billing without Stripe passed");
  dependencies.stripe = billing.devDependencies.stripe;
  // Exercise the shipped TOML, CLI and declared checkout names without contacting Stripe.
  const packagePath = join(dir, "node_modules", billing.name);
  writeFileSync(join(dir, "billing.toml"), readFileSync(join(packagePath, "examples/licenses.toml")));
  writeFileSync(
    join(dir, "provider.ts"),
    `
    process.env.STRIPE_SECRET_KEY="test_only";
    process.env.BILLING_MODE="test";
    delete process.env.REVENUECAT_PROJECT_ID;
    globalThis.fetch=async (url) => {
      if(url!=="https://api.stripe.com/v1/prices/price_pro_annual") throw Error("Unexpected request");
      return Response.json({id:"price_pro_annual",product:"prod_license_pro",type:"one_time",recurring:null,active:true,livemode:false});
    };`,
  );
  run(["--preload", "./provider.ts", join(packagePath, "dist/verify.js"), "billing.toml", "--types"]);
  check(
    setup +
      `
    import {billing} from "@betterlens/billing";
    import {connector} from "@betterlens/connector";
    import Stripe from "stripe";
    import catalog from "./billing.toml";
    import {InferServerPlugin} from "better-auth/client/plugins";
    import {createAuthClient} from "better-auth/client";
    const stripe={client:new Stripe("sk_test_mock"),live:false,webhookSecret:"whsec_test",returnUrl:"https://example.org"};
    const licensing=billing({catalog,providers:{stripe}});
    const key="local-only-betterlens-connector-1234";
    const licenseAuth=betterAuth({...config,plugins:[licensing,connector({apiKey:key,billing:true,experimentalNameSearch:true})]});
    const client=createAuthClient({plugins:[InferServerPlugin<typeof licenseAuth,"betterlens-billing">()]});
    type Order = Parameters<typeof client.stripe.checkout>[0];
    const valid:Order={license:"pro"};
    // @ts-expect-error This catalog has no wallet.
    const wallet=client.credits;
    // @ts-expect-error Certificate signing is disabled.
    const certificate=client.licenses.certificate;
    // @ts-expect-error The TOML contains no license named gold.
    const invalid:Order={license:"gold"};
    await (await getMigrations(licenseAuth.options)).runMigrations();
    checkTables("billingAccounts","billingLicensePayments");
    await licenseAuth.$context;
    const features=await licenseAuth.handler(new Request(config.baseURL+"/api/auth/betterlens/features",{headers:{authorization:"Bearer "+key}}));
    deepStrictEqual(await features.json(),{version:1,sessions:true,nameSearch:true,organizations:false,plans:false,credits:false,licenses:true});
    if(!licenseAuth.api.getLicense || await licensing.licenses.get("new")) throw Error("Invalid license");
    const pro={credits:0,stripe:{product:"prod_pro",price:"price_monthly"},revenuecat:{ios:"monthly",android:"monthly"}};
    const plugin=billing({catalog:{subscriptions:{pro}},providers:{
      stripe,
      revenuecat:{entitlement:"paid",apiKey:"test",environment:"SANDBOX",webhookToken:"local-only-betterlens-webhook-1234"}}});
    const options={...config,plugins:[plugin,connector({apiKey:"local-only-betterlens-connector-1234"})]};
    await (await getMigrations(options)).runMigrations();
    const auth=betterAuth(options);
    if(!auth.api.beginCheckout || !auth.api.stripeCheckout || !auth.api.stripePortal || !auth.api.stripeWebhook || !auth.api.revenueCatWebhook)throw Error("Missing endpoints");
    checkTables("billingAccounts","billingLicensePayments");
    db.close();`,
  );
  for (const name of [billing.name, connector.name]) {
    const path = join(dir, "node_modules", name);
    if (readFileSync(join(path, "LICENSE"), "utf8") !== readFileSync("LICENSE", "utf8"))
      throw Error("Unexpected license in " + name);
    const docs = ["README.md"];
    if (name === billing.name) {
      for (const file of readdirSync(join(path, "docs"))) {
        if (file.endsWith(".md")) docs.push(join("docs", file));
      }
    }
    for (const doc of docs) {
      const markdown = readFileSync(join(path, doc), "utf8");
      for (const [, link] of markdown.matchAll(/\]\(([^)#]+)[^)]*\)/g)) {
        if (link && !link.includes("://") && !existsSync(join(path, dirname(doc), link)))
          throw Error("Broken link " + link);
      }
    }
  }
  console.log("Both plugins with Stripe and documentation passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
