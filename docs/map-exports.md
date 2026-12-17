# Export and embed maps

Create a downloadable edition from selected supported Layers. Export different
Layer selections or Projects as separate editions. Each edition retains its
included data, styling, attribution and declared dependencies; it does not fetch
another Project when a reader changes the view.

In an account Project, open **Project → Export offline vector map…**. In the
browser-local workspace, open **Project → Publish with OpenGeo…**, then choose
the desired format in **Export interactive map**. Opening that dialog does not
publish anything. Review the selected Layers and redistribution terms before
downloading.

| Format | Use |
| --- | --- |
| Interactive HTML | Open the selected map as a standalone document. Offline scope depends on the dependencies declared in the export. |
| Developer bundle | Import `map.mjs` into a website or notebook, with the included MapLibre runtime and CSS. The ZIP includes a preview, examples, isolated adapter and checksums. |
| Publishing source ZIP | Import a source edition into a configured OpenGeo Publication. Import remains private and unreviewed; hosting requires its own build, review and deliberate release. |

Choose a title, reading notes, layout, height and opening camera view. Title,
controls, legend, camera overview, feature details and notes panels offer
Auto/Show/Hide. Map and source information remain available. The current camera
and up to 31 compatible saved camera views/bookmarks can travel with the edition.
Named views change the camera over the same included data.

## Customize a native instance

Load the bundled MapLibre CSS, then use the module and runtime together:

```js
import {createView, artifact} from "./map.mjs";
import {maplibre} from "./runtime/maplibre.mjs";

const view = createView({
  maplibre,
  title: "Study area",
  notes: "Read alongside the source qualifications.",
  layout: "map-first",
  width: "100%",
  height: 480,
  components: {legend: false, inset: true, notes: true},
  viewId: artifact.presentation.views[0].id
});
document.querySelector("main").append(view);
await view.ready;
await view.update({layout: "balanced", components: {legend: true}});
// Dispose when the host removes this instance:
// view.dispose();
```

Use `balanced`, `map-first` or `compare` for layout. Component keys are `title`,
`controls`, `legend`, `inset`, `inspector` and `notes`; values accept booleans or
`auto`, `show`, `hide`. Numeric dimensions range from 160 to 1600 pixels; supported
width/height CSS forms are validated. `getPresentation()` and `getLayoutState()`
return the instance's current settings. Existing camera, Layer visibility,
selection and event methods remain available. Instances have independent state.
Pass an `AbortSignal` or Observable `invalidation` for host-managed disposal.

The ZIP's `iframe.mjs` supplies the isolated `createView({html, ...options})`
adapter. Supply its retained `interactive.html` text. The iframe remains opaque
and sandboxed; updates use a bounded MessagePort exchange. Use the generated
examples for native and isolated loading and cleanup.

## Customize a standalone document

The exported HTML accepts allowlisted fragment options, for example:

```text
interactive.html#layout=map-first&legend=hide&inset=show&view=current
```

Supported options include title, notes, height, layout, menu, view and the panel
settings. Duplicate and unsupported options are rejected. Titles and notes are
plain text. These settings change presentation, not data, permissions or source
rights.

## Scope and support

The legend represents basic literal colors; data-driven styling is disclosed as
such. The camera overview is a lightweight location sketch, not evidence of
source coverage or a second basemap. Feature inspection is bounded. Unsupported
content and live dependencies stay explicit. Existing server-hosted viewer
generations retain their pinned contracts; these controls do not upgrade older
published modules automatically.

Focused source, native/isolated browser, offline, narrow-screen and source-ZIP
round-trip checks cover the selected representation. They do not establish fresh
installation acceptance, every provider or a new signed-in publishing journey.
See [release status](../RELEASE_NOTES.md) for the broader limits.

All these export and consumer controls belong to the full Apache-2.0 Community
software. Self-hosted use requires no paid support. Hosting, integration,
consultancy and enterprise support are separately scoped services for the same
software; data and optional provider terms still apply. See
[support](../SUPPORT.md#hosting-and-enterprise-support).
