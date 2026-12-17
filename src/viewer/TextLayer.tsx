// SPDX-License-Identifier: GPL-3.0-or-later
// Transparent text over the page bitmap: native selection, Ctrl+C, screen
// readers. Spans are placed once per page in points (textLayout.ts); the
// page layer's --s turns points into CSS pixels at any zoom.
import { Fragment, memo, useLayoutEffect, useRef } from "react";
import { registerTextLayer } from "./textSelection";
import type { PreparedText } from "./textMeasure";
import styles from "./PageLayers.module.css";

export const TextLayer = memo(function TextLayer({ text }: { text: PreparedText }) {
  const layer = useRef<HTMLDivElement>(null);
  // The end-of-content element is moved around while selecting
  // (textSelection.ts), so React does not own it.
  useLayoutEffect(() => {
    const element = layer.current!;
    const end = document.createElement("div");
    end.className = styles.endOfContent!;
    end.setAttribute("aria-hidden", "true");
    element.append(end);
    const unregister = registerTextLayer(element, { text, end });
    return () => {
      unregister();
      end.remove();
    };
  }, [text]);
  return (
    <div ref={layer} className={styles.text} data-text-layer>
      {text.spans.map((span, index) => (
        <Fragment key={index}>
          <span style={span.style}>{span.text}</span>
          {/* Line ends become line breaks when copying. */}
          {span.eol && <br />}
        </Fragment>
      ))}
    </div>
  );
});
