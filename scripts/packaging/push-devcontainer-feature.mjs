#!/usr/bin/env node
// Stages Kiroshi's Dev Container Feature and collection metadata pinned to the exact npm package
// version and SHA-512 integrity in intentional-release-npm.json, pushes ONLY candidate tags to
// GHCR (with `{}` as each manifest's OCI config as required by docker buildx imagetools), and
// writes both manifest digests to the files requested by intentional-release's build.yml.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { createOciClient, parseOciRepository } from "./oci-client.mjs";
import { stageDevContainerFeature } from "./release-stage.mjs";

export async function pushCandidateDevContainerFeature({
  featureRef,
  collectionRef,
  tag,
  version,
  npmDirectory,
  digestFile,
  collectionDigestFile,
  npmRegistry = "https://registry.npmjs.org",
}) {
  if (!featureRef || !collectionRef || !tag || !version || !digestFile || !collectionDigestFile) {
    throw new Error("Missing required arguments for push-devcontainer-feature.");
  }
  if (!tag.startsWith("candidate-")) {
    throw new Error(`Refusing to push non-candidate tag "${tag}" from build action.`);
  }
  const npmIndexPath = join(resolve(npmDirectory), "intentional-release-npm.json");
  const npmIndex = JSON.parse(readFileSync(npmIndexPath, "utf8"));
  const pkg = npmIndex.packages?.find((entry) => entry.name === "@wyrd-company/kiroshi");
  if (!pkg || pkg.version !== version || !pkg.integrity) {
    throw new Error(`intentional-release-npm.json is missing @wyrd-company/kiroshi@${version} with SHA-512 integrity.`);
  }

  const featureParsed = parseOciRepository(featureRef);
  const collectionParsed = parseOciRepository(collectionRef);
  if (featureParsed.baseUrl !== collectionParsed.baseUrl) {
    throw new Error("Feature and collection references must target the same OCI registry.");
  }
  if (featureParsed.repository === collectionParsed.repository) {
    throw new Error("Feature repository and collection repository must not collide.");
  }

  const scratch = mkdtempSync(join(tmpdir(), "kiroshi-feature-push-"));
  try {
    const staged = stageDevContainerFeature({
      version,
      npmIntegrity: pkg.integrity,
      npmRegistry,
      outDir: scratch,
    });

    const client = createOciClient({ baseUrl: featureParsed.baseUrl, host: featureParsed.host });
    const emptyConfig = Buffer.from("{}", "utf8");

    const featureTarballBytes = readFileSync(staged.tarballPath);
    const featureCfg = await client.pushBlob(featureParsed.repository, emptyConfig);
    const featureLayer = await client.pushBlob(featureParsed.repository, featureTarballBytes);
    const featureManifest = {
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: {
        mediaType: "application/vnd.devcontainers",
        digest: featureCfg.digest,
        size: featureCfg.size,
      },
      layers: [
        {
          mediaType: "application/vnd.devcontainers.layer.v1.tar",
          digest: featureLayer.digest,
          size: featureLayer.size,
          annotations: {
            "org.opencontainers.image.title": `devcontainer-feature-${staged.featureId}.tgz`,
          },
        },
      ],
      annotations: {
        "dev.containers.metadata": JSON.stringify(staged.metadata),
        "io.wyrd.kiroshi.npm.version": version,
        "io.wyrd.kiroshi.npm.integrity": pkg.integrity,
      },
    };
    const featureDigest = await client.pushManifest(featureParsed.repository, tag, featureManifest);

    const collectionBytes = readFileSync(staged.collectionPath);
    const colCfg = await client.pushBlob(collectionParsed.repository, emptyConfig);
    const colLayer = await client.pushBlob(collectionParsed.repository, collectionBytes);
    const collectionManifest = {
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: {
        mediaType: "application/vnd.devcontainers",
        digest: colCfg.digest,
        size: colCfg.size,
      },
      layers: [
        {
          mediaType: "application/vnd.devcontainers.collection.layer.v1+json",
          digest: colLayer.digest,
          size: colLayer.size,
          annotations: {
            "org.opencontainers.image.title": "devcontainer-collection.json",
          },
        },
      ],
    };
    const collectionDigest = await client.pushManifest(collectionParsed.repository, tag, collectionManifest);

    writeFileSync(resolve(digestFile), `${featureDigest}\n`, "utf8");
    writeFileSync(resolve(collectionDigestFile), `${collectionDigest}\n`, "utf8");
    return { featureDigest, collectionDigest };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      feature: { type: "string" },
      collection: { type: "string" },
      tag: { type: "string" },
      version: { type: "string" },
      "npm-directory": { type: "string" },
      "digest-file": { type: "string" },
      "collection-digest-file": { type: "string" },
      "npm-registry": { type: "string" },
    },
  });
  pushCandidateDevContainerFeature({
    featureRef: values.feature,
    collectionRef: values.collection,
    tag: values.tag,
    version: values.version,
    npmDirectory: values["npm-directory"],
    digestFile: values["digest-file"],
    collectionDigestFile: values["collection-digest-file"],
    npmRegistry: values["npm-registry"] ?? "https://registry.npmjs.org",
  })
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`push-devcontainer-feature: ${error.message}\n`);
      process.exit(1);
    });
}
