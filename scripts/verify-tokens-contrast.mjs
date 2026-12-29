// Keep the root CLI on the same audit implementation as the web build and CI.
import { verifyTokensContrast } from "../apps/web/scripts/verify-tokens-contrast.mjs";

const report = await verifyTokensContrast();
console.log(`[verify-tokens-contrast] ${report.totalAssertions} assertions, 0 violations`);
