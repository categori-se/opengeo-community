import {CatalogPreservationStatus} from "./CatalogPreservationStatus.js";
import {catalogSpatialStatus} from "../lib/catalogSpatialStatus.js";

// The production and anonymous Catalogs share presentation, not authorization.
export function CatalogResourceTable(datasets, projects, {adapter=null, placeUri=null,
  expandGroups=true, groupState=null, datasetHref, mapActionFactory,
  placeMatchFactory=null, preservationView=CatalogPreservationStatus} = {}) {
  if (!datasets.length) return text("p", "No matching datasets are visible to your role.", "platform-note");
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const root = document.createElement("div");
  root.className = "platform-catalog-grouped-results";
  root.style.minWidth = "0";
  root.append(text("small", "Grouped by data library · counts show loaded records", "platform-note"));
  const groups = new Map(), retainedIds = new Set();
  const previews = new Set();
  let disposed = false;
  root.dispose = () => {disposed = true; for (const preview of previews) preview.dispose(); previews.clear();};
  const appendRecords = records => {for (const dataset of records) {
    if (disposed) return;
    if (retainedIds.has(dataset.id)) continue;
    retainedIds.add(dataset.id);
    // Only the recorded library identity defines a relationship. Similar names,
    // provider types and geographic tags do not establish one.
    const key = dataset.projectId ?? null;
    let group = groups.get(key);
    if (!group) {
      const details = document.createElement("details");
      details.className = "catalog-source-group platform-catalog-resource-group";
      if (key) details.dataset.projectId = key;
      details.dataset.groupKey = JSON.stringify(["resource-library", key]);
      details.open = groupState?.get(details.dataset.groupKey) ?? expandGroups;
      const summary = document.createElement("summary"), count = text("span", "");
      summary.append(text("strong", projectNames.get(key) ?? (key ? "Data library unavailable" : "Individually accessible datasets")), count);
      const scroll = document.createElement("div");
      scroll.className = "catalog-directory-scroll";
      scroll.style.maxWidth = "100%";
      scroll.tabIndex = 0;
      scroll.setAttribute("role", "region");
      scroll.setAttribute("aria-label", `${projectNames.get(key) ?? "Accessible datasets"} loaded datasets`);
      const table = document.createElement("table");
      table.className = "data-table platform-catalog-table";
      const head = document.createElement("thead"), headRow = document.createElement("tr");
      for (const label of ["Dataset", "Data library", "Format", "Preservation", "Sensitivity", "Spatial search", "Updated"]) {
        const heading = text("th", label); heading.scope = "col"; headRow.append(heading);
      }
      head.append(headRow);
      const body = document.createElement("tbody");
      table.append(head, body); scroll.append(table); details.append(summary, scroll); root.append(details);
      group = {body, count, loaded:0}; groups.set(key, group);
    }
    const row = document.createElement("tr");
    row.className = "platform-catalog-resource-row";
    row.dataset.datasetId = dataset.id;
    const identity = document.createElement("td");
    identity.append(link(dataset.name, datasetHref(dataset)));
    const mapAction = mapActionFactory({dataset, adapter, beforeOpen: () => {
      if (mapAction.panel.isConnected) return;
      const previewRow = document.createElement("tr");
      previewRow.className = "platform-catalog-map-row";
      const previewCell = document.createElement("td");
      previewCell.colSpan = 7;
      previewCell.append(mapAction.panel);
      previewRow.append(previewCell);
      row.after(previewRow);
    }});
    if (mapAction) {previews.add(mapAction); identity.append(mapAction.button);}
    if(placeUri && placeMatchFactory && typeof adapter?.getDatasetKnowledge === "function") identity.append(placeMatchFactory({adapter,datasetId:dataset.id,placeUri}));
    const preservation = document.createElement("td");
    preservation.append(preservationView({dataset, detailsHref: datasetHref(dataset), compact:true}));
    row.append(
      identity,
      text("td", projectNames.get(dataset.projectId) ?? "Explicit dataset grant"),
      text("td", dataset.format),
      preservation,
      badgeCell(dataset.classification),
      text("td", catalogSpatialStatus(dataset)),
      text("td", Number.isFinite(Date.parse(dataset.updatedAt)) ? new Date(dataset.updatedAt).toLocaleDateString() : "Not supplied")
    );
    group.body.append(row);
    group.loaded++;
    group.count.textContent = `${group.loaded} loaded ${group.loaded === 1 ? "dataset" : "datasets"}`;
  }};
  root.appendRecords = appendRecords;
  appendRecords(datasets);
  return root;
}

function text(tag, value, className="") {const e=document.createElement(tag);e.textContent=value;if(className)e.className=className;return e;}
function link(label, href) {const e=text("a",label);e.href=href;return e;}
function badgeCell(value) {const e=document.createElement("td");e.append(text("span",value,`badge ${value}`));return e;}
