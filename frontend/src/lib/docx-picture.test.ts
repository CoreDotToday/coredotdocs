import { describe, expect, it } from "vitest";
import { drawingLayoutAttrs, drawingSizePx, drawingWithSize } from "./docx-picture";
import { drawingWrapOf, withDrawingWrap } from "./docx-engine";

// 줄 안 그림 60mm × 37.5mm (1mm = 36000 EMU)
const INLINE =
  '<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="2160000" cy="1350000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="1" name="그림 1"/>' +
  '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="p.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
  '<pic:blipFill><a:blip r:embed="rId5"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2160000" cy="1350000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
  "</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>";

describe("그림 drawing XML", () => {
  it("크기를 읽고 바꾼다: wp:extent와 그림 자신의 a:ext가 함께 바뀌고, 같은 크기면 바이트가 그대로다", () => {
    expect(drawingSizePx(INLINE)).toEqual({ widthPx: 2160000 / 9525, heightPx: 1350000 / 9525 });
    expect(drawingWithSize(INLINE, 2160000 / 9525, 1350000 / 9525)).toBe(INLINE);
    const sized = drawingWithSize(INLINE, 151.18, 94.49); // 40mm × 25mm
    expect(sized).toContain('<wp:extent cx="1439990" cy="900017"/>');
    expect(sized).toContain('<a:ext cx="1439990" cy="900017"/>');
    expect(sized).toContain('<a:off x="0" y="0"/>'); // 다른 곳은 그대로
    expect(drawingWithSize(INLINE, 0, 10)).toBe(INLINE);
  });

  it("줄 안 그림의 화면 속성은 모두 비어 있다", () => {
    expect(drawingWrapOf(INLINE)).toBeNull();
    expect(drawingLayoutAttrs(INLINE)).toEqual({ wrap: null, offsetXEmu: null, offsetYEmu: null, relV: null, relH: null, wrapDistTopEmu: null, wrapDistBottomEmu: null, wrapDistLeftEmu: null, wrapDistRightEmu: null });
  });

  it("배치를 바꾸면 wp:anchor가 되고 화면 속성이 그 XML에서 읽힌다 — 크기와 그림은 그대로", () => {
    const square = withDrawingWrap(INLINE, "square-left");
    expect(square).toContain("<wp:anchor ");
    expect(square).toContain("<wp:wrapSquare");
    expect(square).toContain('<wp:extent cx="2160000" cy="1350000"/>');
    expect(square).toContain('<a:blip r:embed="rId5"/>');
    expect(drawingLayoutAttrs(square)).toMatchObject({ wrap: "square-left", offsetXEmu: null, offsetYEmu: 0, wrapDistLeftEmu: 114300, wrapDistRightEmu: 114300, wrapDistTopEmu: 0, wrapDistBottomEmu: 0 });
    expect(drawingWrapOf(withDrawingWrap(INLINE, "square-right"))).toBe("square-right");
    expect(drawingWrapOf(withDrawingWrap(INLINE, "topBottom"))).toBe("topBottom");
    const behind = withDrawingWrap(INLINE, "behind");
    expect(behind).toContain('behindDoc="1"');
    expect(drawingWrapOf(behind)).toBe("behind");
    expect(drawingWrapOf(withDrawingWrap(behind, "front"))).toBe("front");
  });

  it("자리를 주면 단 왼쪽·문단 위에서 잰 값으로 적힌다", () => {
    const placed = withDrawingWrap(INLINE, "front", { xEmu: 1428750, yEmu: 857250 });
    expect(placed).toContain('<wp:positionH relativeFrom="column"><wp:posOffset>1428750</wp:posOffset></wp:positionH>');
    expect(placed).toContain('<wp:positionV relativeFrom="paragraph"><wp:posOffset>857250</wp:posOffset></wp:positionV>');
    expect(drawingLayoutAttrs(placed)).toMatchObject({ wrap: "front", offsetXEmu: 1428750, offsetYEmu: 857250 });
  });

  it("떠 있는 그림을 줄 안으로 되돌리면 다시 wp:inline이다", () => {
    const back = withDrawingWrap(withDrawingWrap(INLINE, "square-left"), null);
    expect(back).toContain("<wp:inline ");
    expect(back).not.toContain("wp:anchor");
    expect(back).not.toContain("wp:wrapSquare");
    expect(drawingSizePx(back)).toEqual(drawingSizePx(INLINE));
  });
});
