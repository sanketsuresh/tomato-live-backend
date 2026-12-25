export interface SurgeStats { demand_supply_ratio: number; surge_multiplier: number }

export function calculateSurgeStats(demandOrders: number, availableRiders: number): SurgeStats {
  const demandSupplyRatio = availableRiders > 0 ? demandOrders / availableRiders : demandOrders;
  const surgeMultiplier = demandSupplyRatio > 3 ? 2.0 : demandSupplyRatio > 2 ? 1.5 : demandSupplyRatio > 1 ? 1.25 : 1.0;
  return { demand_supply_ratio: Number(demandSupplyRatio.toFixed(2)), surge_multiplier: surgeMultiplier };
}
