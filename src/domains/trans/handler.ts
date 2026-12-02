import type { SpecialResourceHandler } from "../../resource/handlers/contracts.js";
import { sanitizeTransOutput, transPhaseHooks } from "./service.js";

export const transResourceHandler: SpecialResourceHandler = {
  async query({ client, contract, filters, quick }) {
    return client.forService(contract.service).queryContract(contract, {
      filters,
      ...(quick === undefined ? {} : { quickSearchValue: quick })
    });
  },
  hooks: transPhaseHooks,
  sanitizeOutput: sanitizeTransOutput
};
