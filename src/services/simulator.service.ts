import type { RawCoachInput, StationConfig } from '../types/index.js';

export interface SimulatedTrainRecord {
  trainNo: string;
  trainName: string;
  trainNameHindi: string;
  source: string;
  sourceName: string;
  dest: string;
  destName: string;
  trainType: string;
  scheduledArrival: string;
  expectedArrival: string;
  platform: string;
  cancelled: boolean;
  etaOffsetMinutes: number;
  delayMinutes: number;
  statusNote: string;
  routeCodes: string[];
  coachPosition: RawCoachInput[];
}

export function getSimulatedTrainsForStation(_config: StationConfig): SimulatedTrainRecord[] {
  return [];
}
