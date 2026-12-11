/**
 * Tests for publicExportService — the fallback that finds items @wfcd/items
 * doesn't know yet in Digital Extremes' Public Export.
 */
jest.mock("lzma", () => ({
  decompress: jest.fn((data: Uint8Array, cb: (r: string | null, e?: Error) => void) =>
    cb(Buffer.from(data).toString("utf8"))
  ),
}));

import {
  lookupPublicExportItem,
  parseIndex,
  parseManifest,
  buildImageUrl,
  typeForItem,
  resetPublicExportCache,
} from "../../services/publicExportService";

const PEDESTAL = "/Lotus/Types/Items/ShipDecos/Tau/LisetPropBaroKiTeerXenofloraPedestal";
const PEDESTAL_STORE = "/Lotus/StoreItems/Types/Items/ShipDecos/Tau/LisetPropBaroKiTeerXenofloraPedestal";
const TEXTURE = "/Lotus/Interface/Icons/StoreIcons/ShipDecos/Decorations/Tau/BaroKiTeerXenofloraPedestal.png!00_abc";

const INDEX = [
  "ExportCustoms_en.json!AAA",
  "ExportResources_en.json!BBB",
  "ExportManifest.json!CCC",
  "",
].join("\r\n");

const files: Record<string, string> = {
  "https://origin.warframe.com/PublicExport/index_en.txt.lzma": INDEX,
  "https://content.warframe.com/PublicExport/Manifest/ExportResources_en.json!BBB": JSON.stringify({
    ExportResources: [
      { uniqueName: "/Lotus/Types/Items/Other", name: "Other" },
      {
        uniqueName: PEDESTAL,
        // A raw newline inside a string, as DE's manifests sometimes contain.
        name: "Xenoflora Pedestal Decoration",
        description: "In the halls of Tauron Academy",
      },
    ],
  }).replace("Tauron Academy", "Tauron\nAcademy"),
  "https://content.warframe.com/PublicExport/Manifest/ExportCustoms_en.json!AAA": JSON.stringify({ ExportCustoms: [] }),
  "https://content.warframe.com/PublicExport/Manifest/ExportManifest.json!CCC": JSON.stringify({
    Manifest: [{ uniqueName: PEDESTAL, textureLocation: TEXTURE }],
  }),
};

let fetchMock: jest.Mock;

beforeEach(() => {
  resetPublicExportCache();
  fetchMock = jest.fn(async (url: string) => {
    const body = files[url];
    if (body === undefined) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(body, "utf8") };
  });
  (global as any).fetch = fetchMock;
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("lookupPublicExportItem", () => {
  it("finds a Baro item by its store uniqueName, with its official name and icon", async () => {
    const item = await lookupPublicExportItem(PEDESTAL_STORE);

    expect(item).toEqual({
      uniqueName: PEDESTAL,
      name: "Xenoflora Pedestal Decoration",
      description: "In the halls of Tauron Academy",
      manifest: "ExportResources",
      imageUrl: `https://content.warframe.com/PublicExport${TEXTURE}`,
    });
  });

  it("returns null for an item that isn't in the export", async () => {
    await expect(lookupPublicExportItem("/Lotus/StoreItems/Types/Nope/Nothing")).resolves.toBeNull();
  });

  it("returns null instead of throwing when the export can't be reached", async () => {
    fetchMock.mockImplementation(async () => {
      throw new Error("network down");
    });

    await expect(lookupPublicExportItem(PEDESTAL_STORE)).resolves.toBeNull();
  });

  it("reuses downloaded manifests instead of fetching them again", async () => {
    await lookupPublicExportItem(PEDESTAL_STORE);
    const callsAfterFirst = fetchMock.mock.calls.length;

    await lookupPublicExportItem(PEDESTAL_STORE);

    expect(fetchMock.mock.calls.length).toBe(callsAfterFirst);
  });

  it("still returns the item, without an image, if the icon list fails", async () => {
    delete files["https://content.warframe.com/PublicExport/Manifest/ExportManifest.json!CCC"];

    const item = await lookupPublicExportItem(PEDESTAL_STORE);

    expect(item?.name).toBe("Xenoflora Pedestal Decoration");
    expect(item?.imageUrl).toBe("");
  });
});

describe("parsing helpers", () => {
  it("parseIndex maps manifest ids to their hashed filenames", () => {
    const index = parseIndex(INDEX);

    expect(index.get("ExportResources")).toBe("ExportResources_en.json!BBB");
    expect(index.get("ExportManifest")).toBe("ExportManifest.json!CCC");
  });

  it("parseManifest tolerates raw control characters inside strings", () => {
    expect(parseManifest('{"a":"line one\nline two\ttab"}')).toEqual({ a: "line one line two tab" });
  });

  it("buildImageUrl joins a texture path onto the export's image base", () => {
    expect(buildImageUrl(TEXTURE)).toBe(`https://content.warframe.com/PublicExport${TEXTURE}`);
    expect(buildImageUrl(undefined)).toBe("");
  });
});

describe("typeForItem", () => {
  it.each([
    [PEDESTAL, "ExportResources", "Decoration"],
    ["/Lotus/Types/StoreItems/AvatarImages/AvatarImageFoo", "ExportFlavour", "Glyph"],
    ["/Lotus/Upgrades/Mods/Rifle/Expert/Foo", "ExportUpgrades", "Mod"],
    ["/Lotus/Upgrades/CosmeticEnhancers/Offensive/Foo", "ExportUpgrades", "Arcane"],
    ["/Lotus/Weapons/Tenno/Rifle/Foo", "ExportWeapons", "Weapon"],
    ["/Lotus/Upgrades/Skins/Foo", "ExportCustoms", "Cosmetic"],
    ["/Lotus/Types/Items/Unknown", undefined, "Unknown"],
  ])("%s in %s → %s", (uniqueName, manifest, expected) => {
    expect(typeForItem(uniqueName, manifest)).toBe(expected);
  });
});
