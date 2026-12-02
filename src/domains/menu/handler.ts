import type { SpecialResourceHandler } from "../../resource/handlers/contracts.js";
import {
  filterMenus,
  loadMenus,
  menuPhaseHooks
} from "./service.js";

export const menuResourceHandler: SpecialResourceHandler = {
  async query({ client, contract, filters, quick }) {
    const menus = await loadMenus(client.forService(contract.service));
    return filterMenus(menus, filters, quick);
  },
  hooks: menuPhaseHooks
};
