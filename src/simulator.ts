import type { RawCoachInput, StationConfig } from './types.js';

export interface SimulatedTrainRecord {
  trainNo: string;
  trainName: string;
  trainNameHindi: string;
  source: string;
  sourceName: string;
  dest: string;
  destName: string;
  trainType: string;
  platform: string;
  cancelled: boolean;
  etaOffsetMinutes: number;
  delayMinutes: number;
  statusNote: string;
  routeCodes: string[];
  coachPosition: RawCoachInput[];
}

function addMinutesIST(offsetMin: number): { timeStr: string } {
  const istMs = Date.now() + 5.5 * 60 * 60 * 1000 + offsetMin * 60 * 1000;
  const d = new Date(istMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return { timeStr: `${hh}:${mm}` };
}

export function getSimulatedTrainsForStation(config: StationConfig) {
  const code = config.stationCode.toUpperCase();
  const trains: SimulatedTrainRecord[] = [
    {
      trainNo: '18238',
      trainName: 'CHHATTISGARH EXP',
      trainNameHindi: 'छत्तीसगढ़ एक्सप्रेस',
      source: 'ASR',
      sourceName: 'AMRITSAR JN',
      dest: 'BSP',
      destName: 'BILASPUR JN',
      trainType: 'Mail/Express',
      platform: '1',
      cancelled: false,
      etaOffsetMinutes: 7,
      delayMinutes: 12,
      statusNote: `Approaching ${config.stationName} (${code})`,
      routeCodes: ['ASR', 'NDLS', 'NGP', 'R', 'BSP', code, 'AKT', 'CPH'].reverse(),
      coachPosition: [
        { type: 'ENG', number: 'ENG', position: '0' },
        { type: 'SLR', number: 'SLR', position: '1' },
        { type: 'GS', number: 'GS1', position: '2' },
        { type: 'GS', number: 'GS2', position: '3' },
        { type: 'SL', number: 'S1', position: '4' },
        { type: 'SL', number: 'S2', position: '5' },
        { type: 'SL', number: 'S3', position: '6' },
        { type: 'SL', number: 'S4', position: '7' },
        { type: 'SL', number: 'S5', position: '8' },
        { type: 'SL', number: 'S6', position: '9' },
        { type: '3A', number: 'B1', position: '10' },
        { type: '3A', number: 'B2', position: '11' },
        { type: '3A', number: 'B3', position: '12' },
        { type: '2A', number: 'A1', position: '13' },
        { type: '2A', number: 'A2', position: '14' },
        { type: '1A', number: 'H1', position: '15' },
        { type: 'GS', number: 'GS3', position: '16' },
        { type: 'SLR', number: 'EOG', position: '17' },
      ],
    },
    {
      trainNo: '08740',
      trainName: 'BSP RIG MEMU SPL',
      trainNameHindi: 'बिलासपुर रायगढ़ मेमू',
      source: 'BSP',
      sourceName: 'BILASPUR JN',
      dest: 'RIG',
      destName: 'RAIGARH',
      trainType: 'MEMU',
      platform: '2',
      cancelled: false,
      etaOffsetMinutes: 14,
      delayMinutes: 0,
      statusNote: `Departed Bilaspur Jn (BSP)`,
      routeCodes: ['BSP', code, 'JRMG', 'AKT', 'CPH', 'RIG'],
      coachPosition: [
        { type: 'MEMU', number: 'DMC1', position: '0' },
        { type: 'MEMU', number: 'GEN1', position: '1' },
        { type: 'MEMU', number: 'GEN2', position: '2' },
        { type: 'MEMU', number: 'MC1', position: '3' },
        { type: 'MEMU', number: 'GEN3', position: '4' },
        { type: 'MEMU', number: 'GEN4', position: '5' },
        { type: 'MEMU', number: 'GEN5', position: '6' },
        { type: 'MEMU', number: 'DMC2', position: '7' },
      ],
    },
    {
      trainNo: '12860',
      trainName: 'GITANJALI EXP',
      trainNameHindi: 'गीतांजलि एक्सप्रेस',
      source: 'HWH',
      sourceName: 'HOWRAH JN',
      dest: 'CSMT',
      destName: 'MUMBAI CSMT',
      trainType: 'Superfast',
      platform: '1',
      cancelled: false,
      etaOffsetMinutes: 38,
      delayMinutes: 18,
      statusNote: `Crossed Champa Jn (CPH)`,
      routeCodes: ['HWH', 'ROU', 'JSG', 'RIG', 'CPH', 'AKT', code, 'BSP', 'R', 'NGP', 'CSMT'],
      coachPosition: [
        { type: 'ENG', number: 'ENG', position: '0' },
        { type: 'EOG', number: 'EOG1', position: '1' },
        { type: 'GS', number: 'GS1', position: '2', coachType: 'LS' },
        { type: 'SL', number: 'S1', position: '3', coachType: 'LWSCN' },
        { type: 'SL', number: 'S2', position: '4', coachType: 'LWSCN' },
        { type: 'SL', number: 'S3', position: '5', coachType: 'LWSCN' },
        { type: 'SL', number: 'S4', position: '6', coachType: 'LWSCN' },
        { type: '3A', number: 'B1', position: '7', coachType: 'LWACCN' },
        { type: '3A', number: 'B2', position: '8', coachType: 'LWACCN' },
        { type: '3A', number: 'B3', position: '9', coachType: 'LWACCN' },
        { type: '3A', number: 'B4', position: '10', coachType: 'LWACCN' },
        { type: '2A', number: 'A1', position: '11', coachType: 'LWACCW' },
        { type: '2A', number: 'A2', position: '12', coachType: 'LWACCW' },
        { type: '1A', number: 'H1', position: '13', coachType: 'LWFAC' },
        { type: 'GS', number: 'GS2', position: '14', coachType: 'LS' },
        { type: 'EOG', number: 'EOG2', position: '15' },
      ],
    },
    {
      trainNo: '18237',
      trainName: 'CHHATTISGARH EXP',
      trainNameHindi: 'छत्तीसगढ़ एक्सप्रेस',
      source: 'KRBA',
      sourceName: 'KORBA',
      dest: 'ASR',
      destName: 'AMRITSAR JN',
      trainType: 'Mail/Express',
      platform: '1',
      cancelled: false,
      etaOffsetMinutes: 55,
      delayMinutes: 5,
      statusNote: `Running 5 min late near Akaltara (AKT)`,
      routeCodes: ['KRBA', 'CPH', 'AKT', code, 'BSP', 'R', 'NGP', 'NDLS', 'ASR'],
      coachPosition: [
        { type: 'ENG', number: 'ENG', position: '0' },
        { type: 'SLR', number: 'SLR', position: '1' },
        { type: 'GS', number: 'GS1', position: '2' },
        { type: 'SL', number: 'S1', position: '3' },
        { type: 'SL', number: 'S2', position: '4' },
        { type: 'SL', number: 'S3', position: '5' },
        { type: 'SL', number: 'S4', position: '6' },
        { type: '3A', number: 'B1', position: '7' },
        { type: '3A', number: 'B2', position: '8' },
        { type: '2A', number: 'A1', position: '9' },
        { type: 'GS', number: 'GS2', position: '10' },
        { type: 'SLR', number: 'EOG', position: '11' },
      ],
    },
  ];

  return trains.map((t) => {
    const sched = addMinutesIST(t.etaOffsetMinutes - t.delayMinutes);
    const exp = addMinutesIST(t.etaOffsetMinutes);
    return {
      ...t,
      scheduledArrival: sched.timeStr,
      expectedArrival: exp.timeStr,
    };
  });
}
