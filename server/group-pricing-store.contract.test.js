import { MemoryGroupPricingStore } from "./group-pricing-store.js";
import { defineGroupPricingStoreContract } from "./test-support/group-pricing-store-contract.js";

defineGroupPricingStoreContract("内存", () => new MemoryGroupPricingStore());
