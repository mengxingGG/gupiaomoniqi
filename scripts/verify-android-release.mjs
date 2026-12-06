import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const appId = "com.mengxinggg.gupiaomoniqi";

export function parseApkManifest(output) {
  const line = output.split(/\r?\n/).find((value) => value.startsWith("package: "));
  const match = line?.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'(?:\s|$)/);
  const versionCode = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(versionCode) || versionCode < 1) {
    throw new Error("Could not read the embedded Android package, version code and name");
  }
  return { packageName: match[1], versionCode, versionName: match[3] };
}

export function parseSigningCertificates(output) {
  const certs = [...output.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-f]{64})\s*$/gim)]
    .map((match) => match[1].toLowerCase())
    .sort();
  if (!certs.length) throw new Error("No APK signing certificates found");
  return certs;
}

export function verifyReleaseMetadata(candidate, reference, expected) {
  if (candidate.packageName !== appId || candidate.packageName !== reference.packageName) {
    throw new Error("APK package does not match Four Seas Stock Simulator and the previous release");
  }
  if (candidate.versionCode !== expected.versionCode || candidate.versionName !== expected.versionName) {
    throw new Error("Expected version does not match the APK manifest");
  }
  if (candidate.versionCode <= reference.versionCode) {
    throw new Error("Published update must have a higher versionCode than the previous release");
  }
  if (!candidate.certs.length || candidate.certs.join(",") !== reference.certs.join(",")) {
    throw new Error("Signing certificates do not match the previous release");
  }
}

function collect(command, args) {
  const process = spawnSync(command, args, { encoding: "utf8", windowsHide: true, maxBuffer: 1024 * 1024 });
  if (process.error) throw process.error;
  if (process.status !== 0) {
    throw new Error(basename(command) + " exited with " + process.status + ": " + process.stderr.trim());
  }
  return process.stdout;
}

function inspectApk(path, aapt, java, apksigner) {
  return {
    ...parseApkManifest(collect(aapt, ["dump", "badging", path])),
    certs: parseSigningCertificates(collect(java, ["-jar", apksigner, "verify", "--print-certs", path])),
  };
}

function main() {
  const { values } = parseArgs({ options: {
    apk: { type: "string" },
    reference: { type: "string" },
    "version-name": { type: "string" },
    "version-code": { type: "string" },
    sdk: { type: "string" },
    "build-tools": { type: "string" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("node scripts/verify-android-release.mjs --apk FILE --reference PREVIOUS_APK --version-name NAME --version-code CODE [--sdk PATH] [--build-tools 35.0.0]");
    return;
  }
  const sdk = values.sdk || process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  const expectedCode = Number(values["version-code"]);
  if (!sdk || !values.apk || !values.reference || !values["version-name"]
      || !/^\d+$/.test(values["version-code"] || "") || !Number.isSafeInteger(expectedCode) || expectedCode < 1) {
    throw new Error("Provide APK paths, expected Android version, and an SDK (ANDROID_HOME or --sdk)");
  }
  const bin = join(sdk, "build-tools", values["build-tools"] ?? "35.0.0");
  const exe = process.platform === "win32" ? ".exe" : "";
  const aapt = join(bin, "aapt" + exe);
  const apksigner = join(bin, "lib", "apksigner.jar");
  const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java" + exe) : "java";
  if (!existsSync(aapt) || !existsSync(apksigner)) {
    throw new Error("Android Build Tools lacks aapt or apksigner.jar; specify --build-tools for another installed version");
  }
  const candidate = inspectApk(resolve(values.apk), aapt, java, apksigner);
  const reference = inspectApk(resolve(values.reference), aapt, java, apksigner);
  verifyReleaseMetadata(candidate, reference, { versionName: values["version-name"], versionCode: expectedCode });
  console.log(JSON.stringify({
    packageName: candidate.packageName,
    versionCode: candidate.versionCode,
    versionName: candidate.versionName,
    signingMatchesPreviousRelease: true,
  }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
