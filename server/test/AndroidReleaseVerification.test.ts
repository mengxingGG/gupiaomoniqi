import { describe, expect, it } from "vitest";
import { parseApkManifest, parseSigningCertificates, verifyReleaseMetadata } from "../../scripts/verify-android-release.mjs";

const cert = "a".repeat(64);
const alternative = "b".repeat(64);
const old = { packageName: "com.mengxinggg.gupiaomoniqi", versionCode: 10, versionName: "1.1.2", certs: [cert] };
const next = { ...old, versionCode: 11, versionName: "1.2.0" };

describe("Android release metadata preflight", () => {
  it("reads embedded metadata and only full SHA-256 certificate digests", () => {
    expect(parseApkManifest("package: name='com.mengxinggg.gupiaomoniqi' versionCode='11' versionName='1.2.0' platformBuildVersionName='15'\r\n")).toMatchObject({
      packageName: next.packageName, versionName: "1.2.0", versionCode: 11,
    });
    expect(parseSigningCertificates("Signer #2 certificate SHA-256 digest: " + alternative + "\r\nSigner #1 certificate SHA-256 digest: " + cert + "\r\n")).toEqual([cert, alternative]);
    expect(() => parseApkManifest("application-label:'foo'")).toThrow(/embedded/);
    expect(() => parseSigningCertificates("Signer #1 certificate SHA-256 digest: 123")).toThrow(/No APK signing/);
  });

  it("enforces upgrade version, embedded manifest and signer continuity", () => {
    expect(() => verifyReleaseMetadata(next, old, next)).not.toThrow();
    expect(() => verifyReleaseMetadata(old, old, old)).toThrow(/higher versionCode/);
    expect(() => verifyReleaseMetadata(next, old, old)).toThrow(/does not match the APK manifest/);
    expect(() => verifyReleaseMetadata({ ...next, certs: [alternative] }, old, next)).toThrow(/Signing certificates/);
    expect(() => verifyReleaseMetadata({ ...next, packageName: "com.example.fake" }, old, next)).toThrow(/APK package/);
  });
});
