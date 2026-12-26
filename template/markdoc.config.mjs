import { defineMarkdocConfig, component } from '@astrojs/markdoc/config';
import starlightMarkdoc from '@astrojs/starlight-markdoc';

const preset = starlightMarkdoc();
export default defineMarkdocConfig({
  extends: [preset],
  tags: {
    expandable: {
      render: component('./src/components/Expandable.astro'),
      attributes: { title: { type: String, required: true } },
    },
    steplist: { render: component('./src/components/StepList.astro') },
    step: { render: component('./src/components/Step.astro'), attributes: { title: { type: String } } },
    video: {
      render: component('./src/components/Video.astro'),
      selfClosing: true,
      attributes: { src: { type: String, required: true }, title: { type: String } },
    },
  },
  nodes: {
    table: { ...preset.nodes?.table, render: component('./src/components/Table.astro') },
    // `process=false` on code fences keeps `{% %}` inside code samples literal.
    fence: {
      ...preset.nodes.fence,
      attributes: { ...preset.nodes.fence.attributes, process: { type: Boolean, render: false, default: true } },
    },
  },
});
