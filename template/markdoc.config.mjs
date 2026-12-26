import { defineMarkdocConfig, component } from '@astrojs/markdoc/config';
import starlightMarkdoc from '@astrojs/starlight-markdoc';

const preset = starlightMarkdoc();
export default defineMarkdocConfig({
  extends: [preset],
  tags: {
    expandable: {
      render: component('./src/components/Expandable.astro'),
      attributes: { id: { type: String }, title: { type: String, required: true } },
    },
    steplist: { render: component('./src/components/StepList.astro') },
    step: { render: component('./src/components/Step.astro'), attributes: { title: { type: String }, id: { type: String } } },
    doccard: { render: component('./src/components/DocCard.astro'), attributes: { title: { type: String, required: true }, href: { type: String }, description: { type: String }, image: { type: String } } },
    math: { render: component('./src/components/Math.astro'), selfClosing: true, inline: true, attributes: { tex: { type: String, required: true } } },
    mathblock: { render: component('./src/components/MathBlock.astro'), selfClosing: true, attributes: { tex: { type: String, required: true } } },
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
