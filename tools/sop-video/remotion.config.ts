import { Config } from '@remotion/cli/config';
Config.setBrowserExecutable('/opt/pw-browsers/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell'); // ponytail: sandbox path; remove on a normal machine
Config.setCodec('h264');
Config.setCrf(24);
