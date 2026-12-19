/**
 * Which artifact viewer a build-asset filename opens in (`api.ts`). The image
 * list mirrors the server's media allowlist, which leaves `.svg` out, so an
 * SVG opens as text in the editor.
 */
import { describe, expect, it } from "vitest";
import { isImageArtifact, isVideoArtifact } from "../src/api";

describe("artifact viewer selection", () => {
  it("renders raster images in the image viewer", () => {
    for (const name of ["a.png", "a.JPG", "a.jpeg", "a.gif", "a.webp"]) {
      expect(isImageArtifact(name), name).toBe(true);
    }
  });

  it("opens an .svg as text, not as an image or video", () => {
    expect(isImageArtifact("logo.svg")).toBe(false);
    expect(isVideoArtifact("logo.svg")).toBe(false);
  });
});
