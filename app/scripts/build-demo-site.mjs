import {prepareOpenLayersCanvasRuntimeAsset} from "./build-openlayers-canvas-runtime.mjs";
import {preparePrintMathRuntimeAsset} from "./build-print-math-runtime.mjs";
import {isRendererHostHtml, canonicalBrowserDemoRoutes} from "./application-route-inventory.mjs";
import {prepareCesiumRuntime} from "./prepare-cesium-runtime.mjs";
import {prepareMapboxRuntime} from "./prepare-mapbox-runtime.mjs";
import {writeMaplibreExportAssets, prepareMapWorkerAsset} from "./build-maplibre-render-bundle.mjs";
import {spawnSync} from "node:child_process";
import {constants} from "node:fs";
import {copyFile, mkdir, readFile, readdir, rm, stat, utimes, writeFile} from "node:fs/promises";
import {dirname, relative, resolve} from "node:path";
import {build} from "esbuild";
import {fileURLToPath} from "node:url";

import {
  assertPublicArtifactBoundary,
  sealManifest,
  sha256,
  snapshotTree,
  writeJson
} from "./release-utils.mjs";
import {writeStudioPwaAssets} from "./studio-pwa-assets.mjs";
import {buildPublicationEditor} from "./build-publication-editor.mjs";
import {writeThirdPartyNotices} from "./build-third-party-notices.mjs";

const DEMO_ORIGIN = "https://demo.studio.opengeo.tools";
const appRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const workspaceRoot = resolve(appRoot, "..");
const sourceRoot = resolve(appRoot, "dist/demo-source");
const outputRoot = resolve(appRoot, "dist/demo-build");
const manifestPath = resolve(workspaceRoot, "dist/opengeo-demo-build.json");

await Promise.all([
  rm(sourceRoot, {recursive: true, force: true}),
  rm(outputRoot, {recursive: true, force: true})
]);
await stageDemoSource();
const sourceTree = await snapshotTree(sourceRoot);
const sharedCacheRoot = resolve(appRoot, "src/.observablehq/cache");
const demoCacheRoot = resolve(sourceRoot, ".observablehq/cache");
await copyDirectoryStructure(sharedCacheRoot, demoCacheRoot);
await copyTree(sharedCacheRoot, demoCacheRoot);
await prepareMapWorkerAsset(sourceRoot);
await preparePrintMathRuntimeAsset(sourceRoot, {appRoot});
await prepareOpenLayersCanvasRuntimeAsset(sourceRoot, {appRoot});
try {
  runObservableBuild();
} finally {
  await rm(resolve(sourceRoot, ".observablehq"), {recursive: true, force: true});
}
// Same pinned editor and local compilers as Studio; no authentication assets.
// Publications load these optional assets only when an anonymous draft opens.
await buildPublicationEditor(outputRoot);
const pwa = await writeStudioPwaAssets({
  outputRoot,
  applicationId: "opengeo-browser-demo",
  name: "OpenGeo Studio GIS Workbench Demo",
  description: "A browser GIS with personal device Projects, print layouts and portable exports.",
  routes: canonicalBrowserDemoRoutes.map(([path]) => path)
});

await writeMaplibreExportAssets(outputRoot);
await prepareMapboxRuntime(outputRoot);
await prepareCesiumRuntime(outputRoot);
await writeThirdPartyNotices({appRoot, outputRoot});
await mkdir(resolve(outputRoot, "camera-trap-review"), {recursive: true});
await copyTree(resolve(workspaceRoot, "examples/camera-trap-review/data/public"), resolve(outputRoot, "camera-trap-review"));

const artifactTree = await snapshotTree(outputRoot);
const requiredDemoArtifacts = [
  ["geographic overview control", /^_import\/components\/OverviewControl\.[A-Za-z0-9_-]+\.js$/],
  ["MassGIS configuration", /^_file\/data\/massgis-enviroscreen\.[A-Za-z0-9_-]+\.json$/],
  ["MassGIS loader", /^_import\/lib\/massgisDemo\.[A-Za-z0-9_-]+\.js$/],
  ["bounded live feature reader", /^_import\/lib\/liveFeatureSource\.[A-Za-z0-9_-]+\.js$/],
  ["governed browser-platform contract", /^_import\/lib\/browserPlatform\.[A-Za-z0-9_-]+\.js$/],
  ["public demo project model", /^_import\/lib\/publicDemoProject\.[A-Za-z0-9_-]+\.js$/],
  ["anonymous publication workspace", /^_import\/components\/PublicDemoPublication\.[A-Za-z0-9_-]+\.js$/],
  ["native publication editor", /^_import\/components\/PublicationCodeEditor\.[A-Za-z0-9_-]+\.js$/],
  ["publication editor asset manifest", /^editor-assets\/manifest\.json$/],
  ["saved path measurement", /^_import\/lib\/pathMeasurement\.[A-Za-z0-9_-]+\.js$/],
  ["saved area measurement", /^_import\/lib\/areaMeasurement\.[A-Za-z0-9_-]+\.js$/],
  ["saved measurement collection", /^_import\/lib\/savedMeasurement\.[A-Za-z0-9_-]+\.js$/],
  ["layer-order model", /^_import\/lib\/layerOrder\.[A-Za-z0-9_-]+\.js$/],
  ["thematic styling", /^_import\/lib\/thematicStyle\.[A-Za-z0-9_-]+\.js$/]
];
for (const [label, pattern] of requiredDemoArtifacts) {
  if (!artifactTree.files.some(({path}) => pattern.test(path))) {
    throw new Error(`Dedicated demo build is missing its reviewed ${label} artifact`);
  }
}
const html = artifactTree.files.filter(({path}) => path.endsWith(".html") && path !== "offline.html" && !isRendererHostHtml(path));
if (JSON.stringify(html.map(({path}) => path).sort())
  !== JSON.stringify(canonicalBrowserDemoRoutes.map(([, path]) => path).sort())) {
  throw new Error("Demo build must contain only its workbench and public credits pages");
}
const demoHome = await readFile(resolve(outputRoot, "index.html"), "utf8");
if (!/_observablehq\/theme-near-midnight,wide\.[0-9a-f]+\.css/.test(demoHome)
  || /_observablehq\/theme-air,/.test(demoHome)) {
  throw new Error("Demo does not use the same single Observable near-midnight palette as Studio");
}
assertPublicArtifactBoundary(
  artifactTree.files.map(({path}) => path),
  "Dedicated workbench demo",
  {allowWorkbenchDemo: true}
);
for (const forbidden of ["auth-config.json", "login.html", "admin.html", "workspaces.html"]) {
  if (artifactTree.files.some(({path}) => path === forbidden)) {
    throw new Error(`Dedicated demo contains a private Studio artifact: ${forbidden}`);
  }
}

const configuration = await Promise.all([
  "app/observablehq.config.js",
  "app/scripts/demo.observablehq.config.mjs",
  "app/package.json",
  "app/package-lock.json"
].map(async (path) => {
  const body = await readFile(resolve(workspaceRoot, path));
  return {path, bytes: body.length, sha256: sha256(body)};
}));
const routes = canonicalBrowserDemoRoutes.map(([path, htmlPath]) => {
  const file = html.find(file => file.path === htmlPath);
  return {path, htmlPath, bytes: file.bytes, sha256: file.sha256,
    aliases: path === "/" ? [] : [path.slice(1)]};
});
const aliases = routes.flatMap(route => route.aliases.map(key => ({
  key, sourcePath: route.htmlPath, bytes: route.bytes, sha256: route.sha256,
  contentType: "text/html; charset=utf-8"
})));
const manifest = sealManifest({
  schemaVersion: "opengeo.demo-build.1.0.0",
  demoOrigin: DEMO_ORIGIN,
  framework: "@observablehq/framework@1.13.4",
  source: {
    kind: "reviewed-browser-only-workbench",
    configuration,
    sourceTree
  },
  artifactTree,
  routes,
  aliases
});
await writeJson(manifestPath, manifest);

console.log(JSON.stringify({
  outputRoot,
  manifestPath,
  files: artifactTree.files.length,
  htmlPages: html.length,
  aliases: aliases.length,
  pwaCache: pwa.cacheName,
  pwaShellBytes: pwa.shellBytes,
  observableTheme: "near-midnight",
  treeDigest: artifactTree.digest
}, null, 2));

function runObservableBuild() {
  const command = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(command, [
    "exec", "--", "observable", "build", "--config", "scripts/demo.observablehq.config.mjs"
  ], {cwd: appRoot, stdio: "inherit", env: process.env});
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

async function stageDemoSource() {
  const paths = [
    ["../demo/index.md", "index.md"],
    ["credits.md", "credits.md"],
    ["style.css", "style.css"],
    ["components/PublicDemoWorkbench.js", "components/PublicDemoWorkbench.js"],
    ["components/PublicDemoPublication.js", "components/PublicDemoPublication.js"],
    ["components/PublicationCodeEditor.js", "components/PublicationCodeEditor.js"],
    ["components/PublicationCommands.js", "components/PublicationCommands.js"],
    ["components/PublicationPanels.js", "components/PublicationPanels.js"],
    ["components/SourceFileExplorer.js", "components/SourceFileExplorer.js"],
    ["components/ObservableNotebookPreview.js", "components/ObservableNotebookPreview.js"],
    ["components/NotebookCellEditor.js", "components/NotebookCellEditor.js"],
    ["components/FrameworkDraftPreview.js", "components/FrameworkDraftPreview.js"],
    ["lib/publicationDrafts.js", "lib/publicationDrafts.js"],
    ["components/StaticItemSearch.js", "components/StaticItemSearch.js"],
    ["lib/staticItemSearch.js", "lib/staticItemSearch.js"],
    ["lib/providerJson.js", "lib/providerJson.js"],
    ["lib/cogMapLayer.js", "lib/cogMapLayer.js"],
    ["lib/cogPreview.js", "lib/cogPreview.js"],
    ["lib/cogDisplay.js", "lib/cogDisplay.js"],
    ["lib/cogReaderAsset.js", "lib/cogReaderAsset.js"],
    ["assets/cog-reader-3.1.0-beta.0.js.js", "assets/cog-reader-3.1.0-beta.0.js.js"],
    ["assets/licenses/geotiff-3.1.0-beta.0.LICENSE.txt", "assets/licenses/geotiff-3.1.0-beta.0.LICENSE.txt"],
    ["assets/licenses/mathjax-4.1.3.LICENSE.txt", "assets/licenses/mathjax-4.1.3.LICENSE.txt"],
    ["assets/licenses/mathjax-4.1.3.SOURCE-NOTICE.txt", "assets/licenses/mathjax-4.1.3.SOURCE-NOTICE.txt"],
    ["assets/licenses/mathjax-tex-4.1.0.FONT-LICENSE.txt", "assets/licenses/mathjax-tex-4.1.0.FONT-LICENSE.txt"],
    ["assets/licenses/mathjax-newcm-4.1.3.FONT-LICENSE.txt", "assets/licenses/mathjax-newcm-4.1.3.FONT-LICENSE.txt"],
    ["assets/licenses/SIL-OFL-1.1.txt", "assets/licenses/SIL-OFL-1.1.txt"],
    ["assets/licenses/GUST-FONT-LICENSE.txt", "assets/licenses/GUST-FONT-LICENSE.txt"],
    ["assets/licenses/LPPL-1.3c.txt", "assets/licenses/LPPL-1.3c.txt"],
    ["lib/projectFileFormat.js", "lib/projectFileFormat.js"],
    ["components/ProjectVersionExport.js", "components/ProjectVersionExport.js"],
    ["components/WorkbenchView.js", "components/WorkbenchView.js"],
    ["components/FieldsOfTheWorld.js", "components/FieldsOfTheWorld.js"],
    ["components/ProjectSocialBaseline.js", "components/ProjectSocialBaseline.js"],
    ["components/RasterBaseline.js", "components/RasterBaseline.js"],
    ["components/RasterComparison.js", "components/RasterComparison.js"],
    ["components/RasterHeightDifference.js", "components/RasterHeightDifference.js"],
    ["components/RasterPatches.js", "components/RasterPatches.js"],
    ["components/RasterValidation.js", "components/RasterValidation.js"],
    ["components/ReceptorScreeningEvidence.js", "components/ReceptorScreeningEvidence.js"],
    ["lib/apiPreviewContracts.js", "lib/apiPreviewContracts.js"],
    ["lib/apiResponseContracts.js", "lib/apiResponseContracts.js"],
    ["lib/baselineAoi.js", "lib/baselineAoi.js"],
    ["lib/buildingReconciliation.js", "lib/buildingReconciliation.js"],
    ["lib/delimitedImportTemplate.js", "lib/delimitedImportTemplate.js"],
    ["lib/fieldConfidence.js", "lib/fieldConfidence.js"],
    ["lib/fieldInventory.js", "lib/fieldInventory.js"],
    ["lib/fieldsOfTheWorld.js", "lib/fieldsOfTheWorld.js"],
    ["lib/gpxExport.js", "lib/gpxExport.js"],
    ["lib/gxTour.js", "lib/gxTour.js"],
    ["lib/historicalComparisonView.js", "lib/historicalComparisonView.js"],
    ["lib/kmlGeometrySettings.js", "lib/kmlGeometrySettings.js"],
    ["lib/kmlStyle.js", "lib/kmlStyle.js"],
    ["lib/kmlTime.js", "lib/kmlTime.js"],
    ["lib/kmlView.js", "lib/kmlView.js"],
    ["lib/managedCogIdentity.js", "lib/managedCogIdentity.js"],
    ["lib/plusCode.js", "lib/plusCode.js"],
    ["lib/projectSocialBaseline.js", "lib/projectSocialBaseline.js"],
    ["lib/publishedBaselineSources.js", "lib/publishedBaselineSources.js"],
    ["lib/rasterAnalysisArchive.js", "lib/rasterAnalysisArchive.js"],
    ["lib/rasterBaseline.js", "lib/rasterBaseline.js"],
    ["lib/rasterComparison.js", "lib/rasterComparison.js"],
    ["lib/rasterHeightDifference.js", "lib/rasterHeightDifference.js"],
    ["lib/rasterPatches.js", "lib/rasterPatches.js"],
    ["lib/rasterValidation.js", "lib/rasterValidation.js"],
    ["lib/receptorScreening.js", "lib/receptorScreening.js"],
    ["lib/receptorScreeningArchive.js", "lib/receptorScreeningArchive.js"],
    ["lib/socialBaselineEvidence.js", "lib/socialBaselineEvidence.js"],
    ["lib/workbenchSaveState.js", "lib/workbenchSaveState.js"],
    ["components/WorkbenchHelp.js", "components/WorkbenchHelp.js"],
    ["components/AssistantPanel.js", "components/AssistantPanel.js"],
    ["components/AnalysisConsole.js", "components/AnalysisConsole.js"],
    ["components/IdentifyResultsPanel.js", "components/IdentifyResultsPanel.js"],
    ["components/PmtilesConversionEditor.js", "components/PmtilesConversionEditor.js"],
    ["components/SymbologyGallery.js", "components/SymbologyGallery.js"],
    ["components/WorkbenchMapDrawing.js", "components/WorkbenchMapDrawing.js"],
    ["lib/analysisConsole.js", "lib/analysisConsole.js"],
    ["lib/analysisLocalRuntime.js", "lib/analysisLocalRuntime.js"],
    ["lib/landCoverStyle.js", "lib/landCoverStyle.js"],
    ["lib/massgisSymbology.js", "lib/massgisSymbology.js"],
    ["lib/pmtilesOptions.js", "lib/pmtilesOptions.js"],
    ["lib/pointClustering.js", "lib/pointClustering.js"],
    ["lib/pointSymbolPixels.js", "lib/pointSymbolPixels.js"],
    ["lib/pointSymbolRegistry.js", "lib/pointSymbolRegistry.js"],
    ["lib/referenceSymbolPixels.js", "lib/referenceSymbolPixels.js"],
    ["lib/symbologyCatalog.js", "lib/symbologyCatalog.js"],
    ["lib/symbologyReferences.js", "lib/symbologyReferences.js"],
    ["lib/workbenchFeatureQuery.js", "lib/workbenchFeatureQuery.js"],
    ["components/LocalProjectLibrary.js", "components/LocalProjectLibrary.js"],
    ["components/BrowserPrintStudio.js", "components/BrowserPrintStudio.js"],
    ["components/ProjectPrintEditor.js", "components/ProjectPrintEditor.js"],
    ["lib/localProjectStore.js", "lib/localProjectStore.js"],
    ["lib/printLayouts.js", "lib/printLayouts.js"],
    ["lib/printTemplates.js", "lib/printTemplates.js"],
    ["lib/qgisPrintTemplates.js", "lib/qgisPrintTemplates.js"],
    ["lib/printDataFrames.js", "lib/printDataFrames.js"],
    ["lib/continuousStyle.js", "lib/continuousStyle.js"],
    ["lib/printContinuousLegend.js", "lib/printContinuousLegend.js"],
    ["lib/printVectorScene.js", "lib/printVectorScene.js"],
    ["lib/printRasterLegend.js", "lib/printRasterLegend.js"],
    ["lib/printTextFrames.js", "lib/printTextFrames.js"],
    ["lib/printTextSvg.js", "lib/printTextSvg.js"],
    ["lib/printMathSvg.js", "lib/printMathSvg.js"],
    ["lib/printMathAttachment.js", "lib/printMathAttachment.js"],
    ["assets/print-math-runtime.js.js", "assets/print-math-runtime.js.js"],
    ["lib/printMathRuntime.js", "lib/printMathRuntime.js"],
    ["lib/printMathNotices.js", "lib/printMathNotices.js"],
    ["lib/printVectorPdf.js", "lib/printVectorPdf.js"],
    ["lib/printGeoPdf.js", "lib/printGeoPdf.js"],
    ["lib/printFontAttachments.js", "lib/printFontAttachments.js"],
    ["lib/figurePrintPack.js", "lib/figurePrintPack.js"],
    ["components/RendererPanel.js", "components/RendererPanel.js"],
    ["components/LayerFolders.js", "components/LayerFolders.js"],
    ["components/LayerInfo.js", "components/LayerInfo.js"],
    ["components/PatternLegend.js", "components/PatternLegend.js"],
    ["lib/cartographicPatterns.js", "lib/cartographicPatterns.js"],
    ["lib/pointSymbols.js", "lib/pointSymbols.js"],
    ["lib/featureHalo.js", "lib/featureHalo.js"],
    ["lib/cesiumAdapter.js", "lib/cesiumAdapter.js"],
    ["lib/cesiumBasemap.js", "lib/cesiumBasemap.js"],
    ["lib/cesiumFrame.js", "lib/cesiumFrame.js"],
    ["lib/cesiumFrameHost.js", "lib/cesiumFrameHost.js"],
    ["lib/cesiumLabelAnchors.js", "lib/cesiumLabelAnchors.js"],
    ["lib/cesiumLabelLayout.js", "lib/cesiumLabelLayout.js"],
    ["lib/cesiumLabels.js", "lib/cesiumLabels.js"],
    ["lib/cesiumLayers.js", "lib/cesiumLayers.js"],
    ["lib/cesiumLoader.js", "lib/cesiumLoader.js"],
    ["lib/cesiumRuntime.js", "lib/cesiumRuntime.js"],
    ["lib/cesiumStyle.js", "lib/cesiumStyle.js"],
    ["lib/cesiumStyleAdmission.js", "lib/cesiumStyleAdmission.js"],
    ["lib/cesiumWorkbench.js", "lib/cesiumWorkbench.js"],
    ["lib/mapboxSession.js", "lib/mapboxSession.js"],
    ["lib/mapboxAdapter.js", "lib/mapboxAdapter.js"],
    ["lib/mapboxLoader.js", "lib/mapboxLoader.js"],
    ["lib/mapboxRuntime.js", "lib/mapboxRuntime.js"],
    ["lib/rendererSwitch.js", "lib/rendererSwitch.js"],
    ["components/LayerArchiveControl.js", "components/LayerArchiveControl.js"],
    ["lib/layerArchiveRead.js", "lib/layerArchiveRead.js"],
    ["lib/whenConnected.js", "lib/whenConnected.js"],
    ["lib/reviewedDisplayIdentity.js", "lib/reviewedDisplayIdentity.js"],
    ["lib/reviewedArchiveRange.js", "lib/reviewedArchiveRange.js"],
    ["lib/reviewedArchiveTiles.js", "lib/reviewedArchiveTiles.js"],
    ["lib/reviewedArchivePresentation.js", "lib/reviewedArchivePresentation.js"],
    ["lib/reviewedArchiveLayerRanges.js", "lib/reviewedArchiveLayerRanges.js"],
    ["lib/reviewedRasterOverview.js", "lib/reviewedRasterOverview.js"],
    ["lib/browserProjectFile.js", "lib/browserProjectFile.js"],
    ["components/BrowserLayerRegistration.js", "components/BrowserLayerRegistration.js"],
    ["components/LayerStylePicker.js", "components/LayerStylePicker.js"],
    ["lib/layerStyleReference.js", "lib/layerStyleReference.js"],
    ["lib/artifactCanonicalJson.js", "lib/artifactCanonicalJson.js"],
    ["lib/legacyCanonicalJson.js", "lib/legacyCanonicalJson.js"],
    ["lib/portableMapArtifact.js", "lib/portableMapArtifact.js"],
    ["lib/developerMapBundle.js", "lib/developerMapBundle.js"],
    ["lib/publicationMapHandoff.js", "lib/publicationMapHandoff.js"],
    ["components/StudioNavigation.js", "components/StudioNavigation.js"],
    ["components/StaticMapExport.js", "components/StaticMapExport.js"],
    ["components/CogIdentifyResult.js", "components/CogIdentifyResult.js"],
    ["components/ProfileLineOfSight.js", "components/ProfileLineOfSight.js"],
    ["components/RasterViewshed.js", "components/RasterViewshed.js"],
    ["components/Polygon3DMeasurementEditor.js", "components/Polygon3DMeasurementEditor.js"],
    ["components/StudioAccountControls.js", "components/StudioAccountControls.js"],
    ["lib/staticMapExport.js", "lib/staticMapExport.js"],
    ["lib/imageServer.js", "lib/imageServer.js"],
    ["lib/mapServer.js", "lib/mapServer.js"],
    ["lib/mapGraticule.js", "lib/mapGraticule.js"],
    ["components/ImageOverlayEditor.js", "components/ImageOverlayEditor.js"],
    ["components/ShapeEditor.js", "components/ShapeEditor.js"],
    ["components/ResizablePanels.js", "components/ResizablePanels.js"],
    ["components/CameraControls.js", "components/CameraControls.js"],
    ["components/OverviewControl.js", "components/OverviewControl.js"],
    ["components/EsriBasemapOptions.js", "components/EsriBasemapOptions.js"],
    ["lib/esriBasemaps.js", "lib/esriBasemaps.js"],
    ["lib/webMapContext.js", "lib/webMapContext.js"],
    ["lib/imageOverlayEditing.js", "lib/imageOverlayEditing.js"],
    ["lib/mapAuthoringPreview.js", "lib/mapAuthoringPreview.js"],
    ["lib/shapeEditing.js", "lib/shapeEditing.js"],
    ["lib/loadedLayerInstallation.js", "lib/loadedLayerInstallation.js"],
    ["lib/mapFonts.js", "lib/mapFonts.js"],
    ["lib/mapFontAttachments.js", "lib/mapFontAttachments.js"],
    ["lib/archivedGeojson.js", "lib/archivedGeojson.js"],
    ["lib/liveFeatureSource.js", "lib/liveFeatureSource.js"],
    ["lib/browserPlatform.js", "lib/browserPlatform.js"],
    ["lib/assistantProvider.js", "lib/assistantProvider.js"],
    ["lib/wmsSource.js", "lib/wmsSource.js"],
    ["lib/basemapActivation.js", "lib/basemapActivation.js"],
    ["lib/basemapCatalog.js", "lib/basemapCatalog.js"],
    ["lib/basemapGovernance.js", "lib/basemapGovernance.js"],
    ["lib/basemapRuntimeHealth.js", "lib/basemapRuntimeHealth.js"],
    ["lib/basemapSource.js", "lib/basemapSource.js"],
    ["lib/reviewedBasemapSources.js", "lib/reviewedBasemapSources.js"],
    ["lib/geolibreProject.js", "lib/geolibreProject.js"],
    ["lib/geomooseMapbook.js", "lib/geomooseMapbook.js"],
    ["lib/portalConfiguration.js", "lib/portalConfiguration.js"],
    ["lib/portalCatalog.js", "lib/portalCatalog.js"],
    ["lib/applicationRoutes.js", "lib/applicationRoutes.js"],
    ["lib/mapDefinition.js", "lib/mapDefinition.js"],
    ["lib/mapFilter.js", "lib/mapFilter.js"],
    ["lib/layerFieldDependencies.js", "lib/layerFieldDependencies.js"],
    ["components/MapFilterEditor.js", "components/MapFilterEditor.js"],
    ["components/LayerVersionPicker.js", "components/LayerVersionPicker.js"],
    ["lib/mapLayers.js", "lib/mapLayers.js"],
    ["lib/mapRenderer.js", "lib/mapRenderer.js"],
    ["lib/glRendererAdapter.js", "lib/glRendererAdapter.js"],
    ["lib/maplibreAdapter.js", "lib/maplibreAdapter.js"],
    ["lib/mapRendererWorker.js", "lib/mapRendererWorker.js"],
    ["assets/maplibre-worker.js.js", "assets/maplibre-worker.js.js"],
    ["lib/layerOrder.js", "lib/layerOrder.js"],
    ["lib/layerOpacity.js", "lib/layerOpacity.js"],
    ["lib/massgisDemo.js", "lib/massgisDemo.js"],
    ["lib/managedUpload.js", "lib/managedUpload.js"],
    ["lib/temporaryAnnotations.js", "lib/temporaryAnnotations.js"],
    ["lib/publicDemoProject.js", "lib/publicDemoProject.js"],
    ["lib/studioPageBootstrap.js", "lib/studioPageBootstrap.js"],
    ["lib/browserCatalogRestore.js", "lib/browserCatalogRestore.js"],
    ["lib/browserLayerCatalogStore.js", "lib/browserLayerCatalogStore.js"],
    ["lib/publicationPolicy.js", "lib/publicationPolicy.js"],
    ["lib/processingRegistry.js", "lib/processingRegistry.js"],
    ["lib/featureQuery.js", "lib/featureQuery.js"],
    ["lib/governedIdentify.js", "lib/governedIdentify.js"],
    ["lib/spatialBody.js", "lib/spatialBody.js"],
    ["lib/thematicStyle.js", "lib/thematicStyle.js"],
    ["lib/workspaceUiState.js", "lib/workspaceUiState.js"],
    ["lib/workbenchConfig.js", "lib/workbenchConfig.js"],
    ["lib/workbenchStorage.js", "lib/workbenchStorage.js"],
    ["lib/globeView.js", "lib/globeView.js"],
    ["lib/terrainView.js", "lib/terrainView.js"],
    ["lib/terrainGovernance.js", "lib/terrainGovernance.js"],
    ["lib/openScene3d.js", "lib/openScene3d.js"],
    ["lib/historicalImagery.js", "lib/historicalImagery.js"],
    ["lib/cameraTour.js", "lib/cameraTour.js"],
    ["lib/flightSimulation.js", "lib/flightSimulation.js"],
    ["lib/pathMeasurement.js", "lib/pathMeasurement.js"],
    ["lib/sightLineModel.js", "lib/sightLineModel.js"],
    ["lib/gridViewshed.js", "lib/gridViewshed.js"],
    ["lib/polygon3dMeasurement.js", "lib/polygon3dMeasurement.js"],
    ["lib/areaMeasurement.js", "lib/areaMeasurement.js"],
    ["lib/savedMeasurement.js", "lib/savedMeasurement.js"],
    ["lib/globeTelemetry.js", "lib/globeTelemetry.js"],
    ["lib/globeInteraction.js", "lib/globeInteraction.js"],
    ["lib/kmlPlaces.js", "lib/kmlPlaces.js"],
    ["lib/kmlNetworkLink.js", "lib/kmlNetworkLink.js"],
    ["lib/spatialInterchange.js", "lib/spatialInterchange.js"],
    ["lib/gpxImport.js", "lib/gpxImport.js"],
    ["lib/nmeaImport.js", "lib/nmeaImport.js"],
    ["lib/oziImport.js", "lib/oziImport.js"],
    ["lib/delimitedTextImport.js", "lib/delimitedTextImport.js"],
    ["components/DelimitedTextImport.js", "components/DelimitedTextImport.js"],
    ["lib/archiveLayerExport.js", "lib/archiveLayerExport.js"],
    ["data/massgis-enviroscreen.json", "data/massgis-enviroscreen.json"],
    ["data/public-demo-catalog.json", "data/public-demo-catalog.json"],
    ["data/sample-public-facilities.geojson", "data/sample-public-facilities.geojson"],
    ["components/CameraTrapShowcase.js", "components/CameraTrapShowcase.js"],
    ["components/CatalogPreservationStatus.js", "components/CatalogPreservationStatus.js"],
    ["components/CatalogResourceTable.js", "components/CatalogResourceTable.js"],
    ["components/CompatibilityMapControls.js", "components/CompatibilityMapControls.js"],
    ["components/DemoCatalog.js", "components/DemoCatalog.js"],
    ["components/GeoTiffSuperOverlayExport.js", "components/GeoTiffSuperOverlayExport.js"],
    ["components/KmlAdvancedControls.js", "components/KmlAdvancedControls.js"],
    ["components/MapControllerControls.js", "components/MapControllerControls.js"],
    ["components/MapView.js", "components/MapView.js"],
    ["components/PanoramaViewer.js", "components/PanoramaViewer.js"],
    ["components/RasterSuperOverlayExport.js", "components/RasterSuperOverlayExport.js"],
    ["components/TourMediaControls.js", "components/TourMediaControls.js"],
    ["data/public-source-examples.json", "data/public-source-examples.json"],
    ["lib/analysisEvidence.js", "lib/analysisEvidence.js"],
    ["lib/cameraEvidence.js", "lib/cameraEvidence.js"],
    ["lib/cameraEvidencePackage.js", "lib/cameraEvidencePackage.js"],
    ["lib/canvasRasterSource.js", "lib/canvasRasterSource.js"],
    ["lib/catalogSpatialStatus.js", "lib/catalogSpatialStatus.js"],
    ["lib/cogInitialView.js", "lib/cogInitialView.js"],
    ["lib/compatibilityWorkspace.js", "lib/compatibilityWorkspace.js"],
    ["lib/fieldMediaEvidence.js", "lib/fieldMediaEvidence.js"],
    ["lib/fieldMediaFrames.js", "lib/fieldMediaFrames.js"],
    ["lib/geolibreHandoff.js", "lib/geolibreHandoff.js"],
    ["lib/historicalAcquisitions.js", "lib/historicalAcquisitions.js"],
    ["lib/kmlModel.js", "lib/kmlModel.js"],
    ["lib/kmlRasterSuperOverlay.js", "lib/kmlRasterSuperOverlay.js"],
    ["lib/kmlRegionation.js", "lib/kmlRegionation.js"],
    ["lib/liveFeatureGml.js", "lib/liveFeatureGml.js"],
    ["lib/mapController.js", "lib/mapController.js"],
    ["lib/modalFocus.js", "lib/modalFocus.js"],
    ["lib/openlayersCanvasContent.js", "lib/openlayersCanvasContent.js"],
    ["lib/openlayersCanvasControls.js", "lib/openlayersCanvasControls.js"],
    ["lib/openlayersCanvasWorkbench.js", "lib/openlayersCanvasWorkbench.js"],
    ["lib/optionalScientificRuntime.js", "lib/optionalScientificRuntime.js"],
    ["lib/panorama.js", "lib/panorama.js"],
    ["lib/printAccessibility.js", "lib/printAccessibility.js"],
    ["lib/printFontFaces.js", "lib/printFontFaces.js"],
    ["lib/publicSourceCatalog.js", "lib/publicSourceCatalog.js"],
    ["lib/publicSourceExamples.js", "lib/publicSourceExamples.js"],
    ["lib/retainedEvidenceAccess.js", "lib/retainedEvidenceAccess.js"],
    ["lib/scientificEvidencePackage.js", "lib/scientificEvidencePackage.js"],
    ["lib/scientificObservationSources.js", "lib/scientificObservationSources.js"],
    ["lib/solarLighting.js", "lib/solarLighting.js"],
    ["lib/tourMedia.js", "lib/tourMedia.js"],
    ["lib/tourMovie.js", "lib/tourMovie.js"],
    ["lib/workbenchTourSceneRuntime.js", "lib/workbenchTourSceneRuntime.js"],
    ["lib/workspaceMode.js", "lib/workspaceMode.js"],
    ["components/ProjectNarrativeEditor.js", "components/ProjectNarrativeEditor.js"],
    ["lib/projectNarrative.js", "lib/projectNarrative.js"],
    ["lib/printAtlas.js", "lib/printAtlas.js"],
    ["components/PublicationSiteSettings.js", "components/PublicationSiteSettings.js"],
    ["lib/publicationSiteConfiguration.js", "lib/publicationSiteConfiguration.js"]
  ];
  for (const [sourcePath, destinationPath] of paths) {
    const source = resolve(appRoot, "src", sourcePath);
    const destination = resolve(sourceRoot, destinationPath);
    await mkdir(dirname(destination), {recursive: true});
    await copyPreservingTimes(source, destination);
  }
  // Reuse the source-package validators without exposing the account API client.
  // This follows the existing capture bundling path; fflate remains shared.
  const archive = await build({absWorkingDir: appRoot,
    entryPoints: [resolve(appRoot, "src/lib/publicationSourceArchive.js")], bundle: true,
    format: "esm", platform: "browser", write: false, treeShaking: true, external: ["fflate"]});
  const archiveCode = archive.outputFiles[0].text;
  if (Buffer.byteLength(archiveCode) > 65536 || /class OpenGeoApiClient|class CognitoBrowserAuth|\/oauth2\/token|\bfetch\(/.test(archiveCode)) {
    throw new Error("Public source-package bundle exceeds its local-only boundary");
  }
  await writeFile(resolve(sourceRoot, "lib/publicationSourceArchive.js"), archiveCode);
  // Package the shared capture form's reachable code behind the anonymous entry.
  // Do not copy authenticated directory/routes into the public surface. Existing
  // staged map modules remain shared rather than bundling another renderer.
  const entry = resolve(appRoot, "src/components/PublicDemoCapture.js");
  const shared = new Set(paths.map(([path]) => resolve(appRoot, "src", path)));
  const capture = await build({entryPoints: [entry], bundle: true, format: "esm",
    platform: "browser", write: false, treeShaking: true, plugins: [{name: "shared-demo-modules", setup(builder) {
      builder.onResolve({filter: /^\.\.?\//}, args => {
        const path = resolve(args.resolveDir, args.path);
        if (shared.has(path)) return {path: relative(dirname(entry), path).replace(/^(?!\.)/, "./"), external: true};
      });
    }}]});
  const captureCode = capture.outputFiles[0].text;
  if (Buffer.byteLength(captureCode) > 2 * 1024 * 1024
    || /class OpenGeoApiClient|class CognitoBrowserAuth|\/oauth2\/token/.test(captureCode)) {
    throw new Error("Public capture bundle exceeds its size or authentication boundary");
  }
  await writeFile(resolve(sourceRoot, "components/PublicDemoCapture.js"), captureCode);
  const fontSource = resolve(appRoot, "src/assets/render-fonts");
  const fontDestination = resolve(sourceRoot, "assets/render-fonts");
  await mkdir(fontDestination, {recursive: true});
  await copyTree(fontSource, fontDestination);
  const printFontDestination = resolve(sourceRoot, "assets/print-fonts");
  await mkdir(printFontDestination, {recursive: true});
  await copyTree(resolve(appRoot, "src/assets/print-fonts"), printFontDestination);
}

async function copyDirectoryStructure(source, destination) {
  await mkdir(destination, {recursive: true});
  for (const entry of await readdir(source, {withFileTypes: true})) {
    if (entry.isDirectory()) {
      await copyDirectoryStructure(resolve(source, entry.name), resolve(destination, entry.name));
    }
  }
}

async function copyPreservingTimes(source, destination) {
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  const info = await stat(source);
  await utimes(destination, info.atime, info.mtime);
}

async function copyTree(source, destination) {
  for (const entry of await readdir(source, {withFileTypes: true})) {
    const from = resolve(source, entry.name);
    const to = resolve(destination, entry.name);
    if (entry.isDirectory()) {
      await mkdir(to, {recursive: true});
      await copyTree(from, to);
    } else if (entry.isFile()) {
      await copyFile(from, to, constants.COPYFILE_EXCL);
    }
  }
}
