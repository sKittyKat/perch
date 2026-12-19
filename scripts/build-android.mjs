// Builds the Android app: dist/Perch-Android-<version>.apk, ready to copy to a phone.
//
//   node scripts/build-android.mjs            build; lists what is missing and asks before downloading
//   node scripts/build-android.mjs --check    only report which build tools this PC has
//   node scripts/build-android.mjs --yes      download what is missing and accept the Android SDK
//                                             licences without asking (your agreement to them)
//   node scripts/build-android.mjs --install  after building, install on the phone plugged in by USB
//
// Three tools are needed, and none of them touches the rest of the PC. They go into one folder
// (~/.perch-build, or PERCH_TOOLS) that can be deleted afterwards:
//   a Java kit        Eclipse Temurin JDK 17      adoptium.net          about 190 MB
//   Gradle            8.9                         services.gradle.org   about 130 MB
//   the Android SDK   platform 35, build tools    dl.google.com         about 400 MB
// A JDK or Android SDK that is already installed (JAVA_HOME, ANDROID_HOME, Android Studio's
// default folder) is used instead of downloading another.

import { spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir, platform, arch } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = join(root, 'android');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const tools = process.env.PERCH_TOOLS || join(homedir(), '.perch-build');
const flags = new Set(process.argv.slice(2));
const WIN = platform() === 'win32';
const OS = WIN ? 'windows' : platform() === 'darwin' ? 'mac' : 'linux';
const exeName = (name) => (WIN ? name + '.exe' : name);
const batName = (name) => (WIN ? name + '.bat' : name);

const GRADLE = '8.9';
const SDK_PLATFORM = 'android-35';
const SDK_BUILD_TOOLS = '35.0.0';
const SDK_TOOLS_BUILD = '11076708'; // Android "command-line tools" package, the part that fetches the rest

const say = (text) => console.log(text);
function fail(text) {
  console.error('\n' + text);
  process.exit(1);
}

// ---- running programs ---------------------------------------------------------------------

// Windows starts .bat files through cmd.exe, which needs every argument quoted.
function run(file, args, options = {}) {
  const viaShell = WIN && /\.(bat|cmd)$/i.test(file);
  const quote = (text) => '"' + String(text).replace(/"/g, '\\"') + '"';
  return viaShell
    ? spawnSync([quote(file), ...args.map(quote)].join(' '), { shell: true, stdio: 'inherit', ...options })
    : spawnSync(file, args, { stdio: 'inherit', ...options });
}

function javaVersion(home) {
  const java = join(home, 'bin', exeName('java'));
  if (!existsSync(java)) return 0;
  const result = spawnSync(java, ['-version'], { encoding: 'utf8' });
  const match = /version "(\d+)/.exec((result.stderr || '') + (result.stdout || ''));
  return match ? Number(match[1]) : 0;
}

// ---- what is here already -----------------------------------------------------------------

// Gradle 8.9 runs on Java 17 to 22; the Android plugin needs at least 17.
function findJdk() {
  const own = join(tools, 'jdk-17');
  const candidates = [process.env.JAVA_HOME, OS === 'mac' ? join(own, 'Contents', 'Home') : own].filter(Boolean);
  for (const home of candidates) {
    const version = javaVersion(home);
    if (version >= 17 && version <= 22) return home;
  }
  return '';
}

function sdkComplete(sdk) {
  return existsSync(join(sdk, 'platforms', SDK_PLATFORM, 'android.jar')) && existsSync(join(sdk, 'build-tools', SDK_BUILD_TOOLS));
}

function findSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    WIN && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : '',
    OS === 'mac' ? join(homedir(), 'Library', 'Android', 'sdk') : '',
    OS === 'linux' ? join(homedir(), 'Android', 'Sdk') : '',
    join(tools, 'android-sdk'),
  ].filter(Boolean);
  return candidates.find(sdkComplete) || '';
}

function findGradle() {
  const gradle = join(tools, 'gradle-' + GRADLE, 'bin', batName('gradle'));
  return existsSync(gradle) ? gradle : '';
}

// ---- fetching what is missing -------------------------------------------------------------

async function download(url, file) {
  say('  downloading ' + url);
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) fail(`Could not download ${url} (${response.status}).`);
  mkdirSync(dirname(file), { recursive: true });
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file));
}

// Unpacks an archive into a fresh folder and returns the single folder it contained.
function unpack(archive, into) {
  rmSync(into, { recursive: true, force: true });
  mkdirSync(into, { recursive: true });
  const zip = archive.endsWith('.zip');
  // Windows ships a tar that reads zip files; elsewhere zips go through unzip.
  const tar = WIN ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const result = zip && !WIN ? run('unzip', ['-q', archive, '-d', into]) : run(tar, [zip ? '-xf' : '-xzf', archive, '-C', into]);
  if (result.status !== 0) fail('Could not unpack ' + archive);
  const entries = readdirSync(into);
  return entries.length === 1 ? join(into, entries[0]) : into;
}

async function installJdk() {
  const cpu = arch() === 'arm64' ? 'aarch64' : 'x64';
  const archive = join(tools, 'downloads', WIN ? 'jdk17.zip' : 'jdk17.tar.gz');
  await download(`https://api.adoptium.net/v3/binary/latest/17/ga/${OS}/${cpu}/jdk/hotspot/normal/eclipse`, archive);
  const inner = unpack(archive, join(tools, 'jdk-17.tmp'));
  rmSync(join(tools, 'jdk-17'), { recursive: true, force: true });
  renameSync(inner, join(tools, 'jdk-17'));
  rmSync(join(tools, 'jdk-17.tmp'), { recursive: true, force: true });
}

async function installGradle() {
  const archive = join(tools, 'downloads', `gradle-${GRADLE}-bin.zip`);
  await download(`https://services.gradle.org/distributions/gradle-${GRADLE}-bin.zip`, archive);
  const inner = unpack(archive, join(tools, 'gradle.tmp'));
  rmSync(join(tools, 'gradle-' + GRADLE), { recursive: true, force: true });
  renameSync(inner, join(tools, 'gradle-' + GRADLE));
  rmSync(join(tools, 'gradle.tmp'), { recursive: true, force: true });
}

async function installSdk(jdk, acceptLicences) {
  const sdk = join(tools, 'android-sdk');
  const manager = join(sdk, 'cmdline-tools', 'latest', 'bin', batName('sdkmanager'));
  if (!existsSync(manager)) {
    const short = WIN ? 'win' : OS;
    const archive = join(tools, 'downloads', 'android-commandline-tools.zip');
    await download(`https://dl.google.com/android/repository/commandlinetools-${short}-${SDK_TOOLS_BUILD}_latest.zip`, archive);
    const inner = unpack(archive, join(tools, 'cmdline.tmp'));
    mkdirSync(join(sdk, 'cmdline-tools'), { recursive: true });
    rmSync(join(sdk, 'cmdline-tools', 'latest'), { recursive: true, force: true });
    renameSync(inner, join(sdk, 'cmdline-tools', 'latest'));
    rmSync(join(tools, 'cmdline.tmp'), { recursive: true, force: true });
  }
  const env = { ...process.env, JAVA_HOME: jdk };
  // Google's licences: shown for you to read and accept, unless --yes said you already do.
  const licences = acceptLicences
    ? run(manager, ['--sdk_root=' + sdk, '--licenses'], { env, input: 'y\n'.repeat(40), stdio: ['pipe', 'inherit', 'inherit'] })
    : run(manager, ['--sdk_root=' + sdk, '--licenses'], { env });
  if (licences.status !== 0) fail('The Android SDK licences were not accepted, so the SDK cannot be installed.');
  const packages = run(manager, ['--sdk_root=' + sdk, 'platform-tools', 'platforms;' + SDK_PLATFORM, 'build-tools;' + SDK_BUILD_TOOLS], {
    env,
    input: 'y\n'.repeat(40),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (packages.status !== 0 || !sdkComplete(sdk)) fail('The Android SDK packages could not be installed.');
  return sdk;
}

// ---- the signing key ----------------------------------------------------------------------

// Android only installs an update over an app signed with the same key, so the key is made
// once and kept (android/perch-release.jks, outside git). Losing it means uninstalling the
// app from the phone before installing a newer build.
function ensureSigningKey(jdk) {
  const properties = join(androidDir, 'keystore.properties');
  const store = join(androidDir, 'perch-release.jks');
  if (existsSync(properties) && existsSync(store)) return;
  rmSync(store, { force: true });
  const password = randomBytes(18).toString('hex');
  const made = run(join(jdk, 'bin', exeName('keytool')), [
    '-genkeypair', '-keystore', store, '-alias', 'perch', '-keyalg', 'RSA', '-keysize', '2048',
    '-validity', '10000', '-storepass', password, '-keypass', password, '-dname', 'CN=Perch',
  ]);
  if (made.status !== 0) fail('Could not make the signing key.');
  writeFileSync(properties, `storeFile=perch-release.jks\nstorePassword=${password}\nkeyAlias=perch\nkeyPassword=${password}\n`);
  say('Made a signing key for your builds: android/perch-release.jks (keep it; it stays out of git).');
}

// ---- main ---------------------------------------------------------------------------------

let jdk = findJdk();
let sdk = findSdk();
let gradle = findGradle();

const missing = [];
if (!jdk) missing.push('a Java kit (Eclipse Temurin JDK 17, about 190 MB, from adoptium.net)');
if (!gradle) missing.push(`Gradle ${GRADLE} (about 130 MB, from services.gradle.org)`);
if (!sdk) missing.push(`the Android SDK (platform ${SDK_PLATFORM.slice(8)} and build tools ${SDK_BUILD_TOOLS}, about 400 MB, from dl.google.com; Google's licences apply)`);

say('Java kit      ' + (jdk || 'missing'));
say('Gradle        ' + (gradle || 'missing'));
say('Android SDK   ' + (sdk || 'missing'));

if (flags.has('--check')) process.exit(missing.length ? 2 : 0);

if (missing.length) {
  say('\nTo build the Android app this PC still needs:');
  for (const item of missing) say('  - ' + item);
  say('They go into ' + tools + ' and nowhere else.');
  if (!flags.has('--yes')) {
    if (!process.stdin.isTTY) fail('Run this again with --yes to download them and accept the Android SDK licences.');
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await prompt.question('Download them now? (y/n) ')).trim().toLowerCase();
    prompt.close();
    if (answer !== 'y' && answer !== 'yes') fail('Nothing was downloaded.');
  }
  mkdirSync(tools, { recursive: true });
  if (!jdk) {
    say('\nJava kit');
    await installJdk();
    jdk = findJdk();
    if (!jdk) fail('The Java kit did not install correctly.');
  }
  if (!gradle) {
    say('\nGradle');
    await installGradle();
    gradle = findGradle();
    if (!gradle) fail('Gradle did not install correctly.');
  }
  if (!sdk) {
    say('\nAndroid SDK');
    sdk = await installSdk(jdk, flags.has('--yes'));
  }
  rmSync(join(tools, 'downloads'), { recursive: true, force: true });
}

if (!existsSync(join(androidDir, 'app', 'src', 'main', 'assets', 'www', 'mobile.html'))) {
  fail('The phone page is missing from the Android project. Run "npm run build:ui" first (or use "npm run build:android").');
}

ensureSigningKey(jdk);

say('\nBuilding the app');
const env = { ...process.env, JAVA_HOME: jdk, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };
const built = run(gradle, [':app:assembleRelease', '--no-daemon', '--console=plain'], { cwd: androidDir, env });
if (built.status !== 0) fail('The Android build failed; the messages above say where.');

const apk = join(androidDir, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
if (!existsSync(apk)) fail('The build finished but no APK was produced at ' + apk);
mkdirSync(join(root, 'dist'), { recursive: true });
const out = join(root, 'dist', `Perch-Android-${pkg.version}.apk`);
copyFileSync(apk, out);
say('\nBuilt ' + out);

if (flags.has('--install')) {
  const adb = join(sdk, 'platform-tools', exeName('adb'));
  if (!existsSync(adb)) fail('adb is not part of this Android SDK, so the app cannot be installed over USB from here. Copy the APK to the phone instead.');
  const installed = run(adb, ['install', '-r', out]);
  if (installed.status !== 0) fail('Could not install on the phone. Is it plugged in, with USB debugging allowed?');
  say('Installed on the phone.');
} else {
  say('Copy it to your phone and open it there, or plug the phone in and run this again with --install.');
}
