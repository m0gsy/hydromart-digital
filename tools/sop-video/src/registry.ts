import type { Script, Timings } from './types';
import s001 from '../data/scripts/001.json';
import t001 from '../data/timings/001.json';
import s002 from '../data/scripts/002.json';
import t002 from '../data/timings/002.json';
import s003 from '../data/scripts/003.json';
import t003 from '../data/timings/003.json';
import s004 from '../data/scripts/004.json';
import t004 from '../data/timings/004.json';
import s005 from '../data/scripts/005.json';
import t005 from '../data/timings/005.json';
import s006 from '../data/scripts/006.json';
import t006 from '../data/timings/006.json';
import s007 from '../data/scripts/007.json';
import t007 from '../data/timings/007.json';
import s008 from '../data/scripts/008.json';
import t008 from '../data/timings/008.json';
import s009 from '../data/scripts/009.json';
import t009 from '../data/timings/009.json';
import s010 from '../data/scripts/010.json';
import t010 from '../data/timings/010.json';
import s011 from '../data/scripts/011.json';
import t011 from '../data/timings/011.json';
import s012 from '../data/scripts/012.json';
import t012 from '../data/timings/012.json';
import s014 from '../data/scripts/014.json';
import t014 from '../data/timings/014.json';
import s015 from '../data/scripts/015.json';
import t015 from '../data/timings/015.json';
import s016 from '../data/scripts/016.json';
import t016 from '../data/timings/016.json';
import s017 from '../data/scripts/017.json';
import t017 from '../data/timings/017.json';
import s018 from '../data/scripts/018.json';
import t018 from '../data/timings/018.json';
import s019 from '../data/scripts/019.json';
import t019 from '../data/timings/019.json';
import s020 from '../data/scripts/020.json';
import t020 from '../data/timings/020.json';
import s021 from '../data/scripts/021.json';
import t021 from '../data/timings/021.json';
import s022 from '../data/scripts/022.json';
import t022 from '../data/timings/022.json';
import s023 from '../data/scripts/023.json';
import t023 from '../data/timings/023.json';
import s024 from '../data/scripts/024.json';
import t024 from '../data/timings/024.json';
import s025 from '../data/scripts/025.json';
import t025 from '../data/timings/025.json';
import s026 from '../data/scripts/026.json';
import t026 from '../data/timings/026.json';
import s027 from '../data/scripts/027.json';
import t027 from '../data/timings/027.json';
import s028 from '../data/scripts/028.json';
import t028 from '../data/timings/028.json';
import s029 from '../data/scripts/029.json';
import t029 from '../data/timings/029.json';
import s030 from '../data/scripts/030.json';
import t030 from '../data/timings/030.json';
import s031 from '../data/scripts/031.json';
import t031 from '../data/timings/031.json';
import s032 from '../data/scripts/032.json';
import t032 from '../data/timings/032.json';
import s033 from '../data/scripts/033.json';
import t033 from '../data/timings/033.json';
import s034 from '../data/scripts/034.json';
import t034 from '../data/timings/034.json';
import s035 from '../data/scripts/035.json';
import t035 from '../data/timings/035.json';
import s036 from '../data/scripts/036.json';
import t036 from '../data/timings/036.json';
import s038 from '../data/scripts/038.json';
import t038 from '../data/timings/038.json';
import s039 from '../data/scripts/039.json';
import t039 from '../data/timings/039.json';
import s040 from '../data/scripts/040.json';
import t040 from '../data/timings/040.json';
import s042 from '../data/scripts/042.json';
import t042 from '../data/timings/042.json';
import s043 from '../data/scripts/043.json';
import t043 from '../data/timings/043.json';
import s044 from '../data/scripts/044.json';
import t044 from '../data/timings/044.json';
import s046 from '../data/scripts/046.json';
import t046 from '../data/timings/046.json';
import s050 from '../data/scripts/050.json';
import t050 from '../data/timings/050.json';
import s051 from '../data/scripts/051.json';
import t051 from '../data/timings/051.json';
import s052 from '../data/scripts/052.json';
import t052 from '../data/timings/052.json';
import s053 from '../data/scripts/053.json';
import t053 from '../data/timings/053.json';
import s054 from '../data/scripts/054.json';
import t054 from '../data/timings/054.json';
import s055 from '../data/scripts/055.json';
import t055 from '../data/timings/055.json';
import s056 from '../data/scripts/056.json';
import t056 from '../data/timings/056.json';
import s057 from '../data/scripts/057.json';
import t057 from '../data/timings/057.json';
import s058 from '../data/scripts/058.json';
import t058 from '../data/timings/058.json';
import s059 from '../data/scripts/059.json';
import t059 from '../data/timings/059.json';
import s060 from '../data/scripts/060.json';
import t060 from '../data/timings/060.json';
import s061 from '../data/scripts/061.json';
import t061 from '../data/timings/061.json';
import s065 from '../data/scripts/065.json';
import t065 from '../data/timings/065.json';
import s066 from '../data/scripts/066.json';
import t066 from '../data/timings/066.json';
import s067 from '../data/scripts/067.json';
import t067 from '../data/timings/067.json';
import s071 from '../data/scripts/071.json';
import t071 from '../data/timings/071.json';
import s072 from '../data/scripts/072.json';
import t072 from '../data/timings/072.json';
import s073 from '../data/scripts/073.json';
import t073 from '../data/timings/073.json';
import s074 from '../data/scripts/074.json';
import t074 from '../data/timings/074.json';
import s075 from '../data/scripts/075.json';
import t075 from '../data/timings/075.json';

// generated by scripts/build-registry.mjs
export const registry: { script: Script; timings: Timings }[] = [
  { script: s001 as Script, timings: t001 },
  { script: s002 as Script, timings: t002 },
  { script: s003 as Script, timings: t003 },
  { script: s004 as Script, timings: t004 },
  { script: s005 as Script, timings: t005 },
  { script: s006 as Script, timings: t006 },
  { script: s007 as Script, timings: t007 },
  { script: s008 as Script, timings: t008 },
  { script: s009 as Script, timings: t009 },
  { script: s010 as Script, timings: t010 },
  { script: s011 as Script, timings: t011 },
  { script: s012 as Script, timings: t012 },
  { script: s014 as Script, timings: t014 },
  { script: s015 as Script, timings: t015 },
  { script: s016 as Script, timings: t016 },
  { script: s017 as Script, timings: t017 },
  { script: s018 as Script, timings: t018 },
  { script: s019 as Script, timings: t019 },
  { script: s020 as Script, timings: t020 },
  { script: s021 as Script, timings: t021 },
  { script: s022 as Script, timings: t022 },
  { script: s023 as Script, timings: t023 },
  { script: s024 as Script, timings: t024 },
  { script: s025 as Script, timings: t025 },
  { script: s026 as Script, timings: t026 },
  { script: s027 as Script, timings: t027 },
  { script: s028 as Script, timings: t028 },
  { script: s029 as Script, timings: t029 },
  { script: s030 as Script, timings: t030 },
  { script: s031 as Script, timings: t031 },
  { script: s032 as Script, timings: t032 },
  { script: s033 as Script, timings: t033 },
  { script: s034 as Script, timings: t034 },
  { script: s035 as Script, timings: t035 },
  { script: s036 as Script, timings: t036 },
  { script: s038 as Script, timings: t038 },
  { script: s039 as Script, timings: t039 },
  { script: s040 as Script, timings: t040 },
  { script: s042 as Script, timings: t042 },
  { script: s043 as Script, timings: t043 },
  { script: s044 as Script, timings: t044 },
  { script: s046 as Script, timings: t046 },
  { script: s050 as Script, timings: t050 },
  { script: s051 as Script, timings: t051 },
  { script: s052 as Script, timings: t052 },
  { script: s053 as Script, timings: t053 },
  { script: s054 as Script, timings: t054 },
  { script: s055 as Script, timings: t055 },
  { script: s056 as Script, timings: t056 },
  { script: s057 as Script, timings: t057 },
  { script: s058 as Script, timings: t058 },
  { script: s059 as Script, timings: t059 },
  { script: s060 as Script, timings: t060 },
  { script: s061 as Script, timings: t061 },
  { script: s065 as Script, timings: t065 },
  { script: s066 as Script, timings: t066 },
  { script: s067 as Script, timings: t067 },
  { script: s071 as Script, timings: t071 },
  { script: s072 as Script, timings: t072 },
  { script: s073 as Script, timings: t073 },
  { script: s074 as Script, timings: t074 },
  { script: s075 as Script, timings: t075 },
];
