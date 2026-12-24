import proj4 from "proj4";
import GeoJSONReader from "jsts/org/locationtech/jts/io/GeoJSONReader.js";
import Coordinate from "jsts/org/locationtech/jts/geom/Coordinate.js";
import Location from "jsts/org/locationtech/jts/geom/Location.js";
import InteriorPointArea from "jsts/org/locationtech/jts/algorithm/InteriorPointArea.js";
import IndexedPointInAreaLocator from "jsts/org/locationtech/jts/algorithm/locate/IndexedPointInAreaLocator.js";
import { parseRegionGeometry, regionPolygons, regionBounds } from "@panoone/sdk/geo";
import { PluginError } from "@panoone/sdk";

export function* sampleRegion(input, spacing) {
  if (!Number.isSafeInteger(spacing) || spacing < 1) throw new PluginError("invalid_data", "采样间距必须为正整数");
  const reader = new GeoJSONReader();
  for (const coordinates of regionPolygons(parseRegionGeometry(input))) {
    const polygon = { type: "Polygon", coordinates };
    const [west, south, east, north] = regionBounds(polygon);
    const projection = proj4("EPSG:4326", `+proj=aeqd +lat_0=${(north + south) / 2} +lon_0=${(west + east) / 2} +datum=WGS84 +units=m`);
    const shape = reader.read({ type: "Polygon", coordinates: coordinates.map(ring => ring.map(point => projection.forward(point))) });
    const bounds = shape.getEnvelopeInternal();
    const locator = new IndexedPointInAreaLocator(reader.read(polygon));
    let emitted = false;
    const firstX = Math.ceil(bounds.getMinX() / spacing) * spacing;
    const firstY = Math.ceil(bounds.getMinY() / spacing) * spacing;
    for (let y = firstY; y <= bounds.getMaxY(); y += spacing) {
      for (let x = firstX; x <= bounds.getMaxX(); x += spacing) {
        const point = projection.inverse([x, y]).map(value => Number(value.toFixed(7)));
        if (locator.locate(new Coordinate(...point)) === Location.EXTERIOR) continue;
        emitted = true;
        yield point;
      }
    }
    if (!emitted) {
      const point = InteriorPointArea.getInteriorPoint(reader.read(polygon));
      yield [point.x, point.y];
    }
  }
}
