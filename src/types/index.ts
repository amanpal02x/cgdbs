export type Direction = 'UP' | 'DOWN' | 'UNKNOWN';

export type PlatformPresetKey =
  | 'SHORT_360'
  | 'MEDIUM_450'
  | 'STANDARD_550'
  | 'LONG_600'
  | 'CUSTOM';

export type UserRole = 'SUPER_ADMIN' | 'DIVISIONAL_ADMIN' | 'STATION_ADMIN';

export interface DivisionRecord {
  id: string;
  code: string;
  name: string;
  zoneCode: string;
  stationCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface UserRecord {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  divisionId: string | null;
  divisionCode?: string | null;
  divisionName?: string | null;
  stationCode: string | null;
  stationName?: string | null;
  isActive: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuthTokenPayload {
  sub: string;
  role: UserRole;
  divisionId: string | null;
  stationCode: string | null;
  iat: number;
  exp: number;
}

export interface ZoneDefinition {
  id: string;
  label: string;
  startM: number;
  endM: number;
  color: string;
}

export interface PlatformConfig {
  platformNo: string;
  preset: PlatformPresetKey;
  lengthM: number;
  zoneCount: number;
  upOffsetM: number;
  downOffsetM: number;
  zones: ZoneDefinition[];
}

export interface StoppingTrainRecord {
  trainNo: string;
  trainName: string;
  source: string;
  sourceName: string;
  destination: string;
  destinationName: string;
  trainType?: string;
  runningDays?: string;
  arrival?: string;
  departure?: string;
  defaultPlatform?: string;
}

export interface DevTestTrainOverride {
  trainNo: string;
  trainName: string;
  dest?: string;
  destName?: string;
  platform: string;
  direction: 'UP' | 'DOWN' | 'AUTO';
  expectedArrival: string;
  delayMinutes: number;
  coaches?: string[];
  statusOverride?: 'UPCOMING' | 'ARRIVED' | 'DEPARTED';
}

export interface StationConfig {
  stationCode: string;
  stationName: string;
  stationNameHindi: string;
  zoneCode: string;
  division: string;
  divisionId?: string | null;
  displayToken?: string;
  displayEnabled?: boolean;
  coachGuidanceEnabled?: boolean;
  coachGuidanceWindowMinutes?: number;
  leftEndLabel?: string;
  rightEndLabel?: string;
  zone1At?: 'DOWN' | 'UP';
  upTowardsLabel: string;
  downTowardsLabel: string;
  upNeighborCodes: string[];
  downNeighborCodes: string[];
  platforms: PlatformConfig[];
  stoppingTrains: StoppingTrainRecord[];
  trainDirections: Record<string, 'UP' | 'DOWN'>;
  hiddenCoachTrains?: string[];
  customRakes: Record<string, string[]>;
  demoMode: 'LIVE' | 'SIMULATED';
  windowMode: 'STRICT_60_15_10' | 'PREVIEW_ALL';
  rotationSeconds: number;
  languageIntervalSeconds: number;
  announcementText: string;
  devTestClockHHMM?: string | null;
  devTestTrain?: DevTestTrainOverride | null;
}

export interface RawCoachInput {
  type?: string;
  number?: string;
  position?: string | number;
  coachType?: string;
  coachClass?: string;
  variant?: string;
}

export interface MappedCoach {
  label: string;
  coachClass: string;
  category: 'ENGINE' | 'GEN' | 'SLEEPER' | 'AC_3' | 'AC_2' | 'AC_1' | 'SLR' | 'OTHER';
  lengthM: number;
  startM: number;
  endM: number;
  centerM: number;
  zoneLabel: string | null;
  exceedsPlatform: boolean;
}

export interface ZoneGuidance {
  zoneLabel: string;
  startM: number;
  endM: number;
  color: string;
  coaches: MappedCoach[];
}

export type ScheduleStage = 'PRIORITY' | 'APPROACHING' | 'UPCOMING' | 'MONITORED' | 'CANCELLED' | 'DEPARTED';

export interface TrainBoardItem {
  trainNo: string;
  trainName: string;
  trainNameHindi?: string;
  source: string;
  sourceName: string;
  dest: string;
  destName: string;
  trainType?: string;
  scheduledArrival: string;
  expectedArrival: string;
  delayMinutes: number;
  etaMinutes: number | null;
  platform: string;
  cancelled: boolean;
  liveStatus?: 'UPCOMING' | 'ARRIVED' | 'DEPARTED';
  stage: ScheduleStage;
  direction: Direction;
  directionSource: 'VERIFIED_CONFIG' | 'ROUTE_INFERRED' | 'UNKNOWN';
  engineSideLabel: string;
  coachSource: 'LIVE_API' | 'HISTORY_API' | 'CONFIGURED_RAKE' | 'UNAVAILABLE';
  statusNote?: string;
  lastUpdate?: string;
  zones: ZoneGuidance[];
  mappedCoaches: MappedCoach[];
  exceedsPlatform: boolean;
  platformLengthM: number;
  upOffsetM: number;
  downOffsetM: number;
}

export interface ApiHealthState {
  hasApiKey: boolean;
  maskedKey: string;
  status: 'CONNECTED' | 'ERROR' | 'SIMULATED' | 'UNCONFIGURED';
  lastError: string | null;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  cachedEntries: number;
  totalCalls: number;
  liveSummary: string | null;
}

export interface DisplayBoardState {
  generatedAt: string;
  dataUpdatedAt?: string | null;
  istTime: string;
  station: {
    code: string;
    name: string;
    nameHindi: string;
    zoneCode: string;
    division: string;
    upTowardsLabel: string;
    downTowardsLabel: string;
    leftEndLabel?: string;
    rightEndLabel?: string;
    zone1At?: 'DOWN' | 'UP';
  };
  mode: 'LIVE' | 'SIMULATED';
  displayEnabled: boolean;
  coachGuidanceEnabled?: boolean;
  coachGuidanceWindowMinutes?: number;
  hiddenCoachTrains?: string[];
  reloadToken?: string;
  windowMode: 'STRICT_60_15_10' | 'PREVIEW_ALL';
  rotationSeconds: number;
  languageIntervalSeconds: number;
  announcementText: string;
  apiHealth: ApiHealthState;
  upcomingTrains: TrainBoardItem[];
  priorityTrains: TrainBoardItem[];
  isPreviewFallback: boolean;
}
