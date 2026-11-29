import { LatLng, Marker, Point, type LatLngExpression, type LeafletMap } from "leaflet";

export interface SlideOptions {
  duration: number;
  keepAtCenter?: boolean;
}

// Leaflet keeps `_map` and `_animatingZoom` out of its public types.
type MarkerInternals = { _map?: LeafletMap | null };
type MapInternals = { _animatingZoom?: boolean };

interface MapInteraction {
  map: LeafletMap;
  dragging: boolean;
  doubleClickZoom: boolean;
  pinchZoom: LeafletMap["options"]["pinchZoom"];
  scrollWheelZoom: LeafletMap["options"]["scrollWheelZoom"];
}

class DriftMarker extends Marker {
  // One frame loop for every sliding marker, instead of one loop per marker.
  private static _sliding = new Set<DriftMarker>();
  private static _frame = 0;

  private _slideToUntil = 0;
  private _slideToDuration = 1000;
  private _slideToLatLng: LatLng = new LatLng(0, 0);
  private _slideFromLatLng: LatLng = new LatLng(0, 0);
  // Start and end in world pixels; interpolated directly and unprojected once per frame.
  private _slideFromPoint = new Point(0, 0);
  private _slideToPoint = new Point(0, 0);
  private _slidePoint = new Point(0, 0);
  private _slideKeepAtCenter = false;
  // Map interaction captured before a keepAtCenter slide; null when nothing to restore.
  private _slideSavedInteraction: MapInteraction | null = null;
  // Map the slide is listening to for zoom changes.
  private _slideListenMap: LeafletMap | null = null;
  private _slideIsMoving = false;
  private _slideLastStep = 0;

  private static _tick(now: number) {
    DriftMarker._frame = 0;
    for (const marker of DriftMarker._sliding) marker._slideStep(now);
    if (DriftMarker._sliding.size > 0 && !DriftMarker._frame) {
      DriftMarker._frame = requestAnimationFrame(DriftMarker._tick);
    }
  }

  private get _slideMap() {
    return (this as unknown as MarkerInternals)._map ?? null;
  }

  // 🍂method slideTo(latlng: LatLng, options: Slide Options): this
  // Moves this marker until `latlng`, like `setLatLng()`, but with a smooth
  // sliding animation. Fires `movestart` and `moveend` events.
  slideTo(latlng: LatLngExpression, options: SlideOptions): this {
    const map = this._slideMap;
    if (!map) return this;

    this._slideStopLoop();
    this._slideDetachMap();

    const duration = Number.isFinite(options.duration) ? Math.max(0, options.duration) : 0;
    const now = performance.now();
    this._slideToDuration = duration;
    this._slideToUntil = now + duration;
    this._slideLastStep = now;
    this._slideFromLatLng = this.getLatLng();
    this._slideToLatLng = new LatLng(latlng);
    this._slideKeepAtCenter = !!options.keepAtCenter;

    // A retarget without keepAtCenter, or onto another map, releases the previous lock.
    const saved = this._slideSavedInteraction;
    if (saved && (!this._slideKeepAtCenter || saved.map !== map)) this._slideRestoreMap();

    if (this._slideKeepAtCenter) {
      this._slideSavedInteraction ??= {
        map,
        dragging: map.dragging.enabled(),
        doubleClickZoom: map.doubleClickZoom.enabled(),
        pinchZoom: map.options.pinchZoom,
        scrollWheelZoom: map.options.scrollWheelZoom,
      };
      map.dragging.disable();
      map.doubleClickZoom.disable();
      map.options.pinchZoom = "center";
      map.options.scrollWheelZoom = "center";
    }

    this._slideListenMap = map;
    map.on("zoom viewreset", this._slideReproject);
    this._slideReproject();

    this.fire("movestart");
    this._slideStep(now);

    return this;
  }

  // 🍂method slideCancel(): this
  // Cancels the sliding animation from `slideTo`, if applicable.
  slideCancel(): this {
    this._slideStopLoop();
    this._slideDetachMap();
    this._slideRestoreMap();
    return this;
  }

  setLatLng(latlng: LatLngExpression): this {
    if (!this._slideIsMoving) this.slideCancel();
    return super.setLatLng(latlng);
  }

  onRemove(map: LeafletMap): void {
    this.slideCancel();
    super.onRemove(map);
  }

  // World pixels are only zoom-dependent, so re-project when the zoom changes.
  private _slideReproject = () => {
    const map = this._slideListenMap;
    if (!map) return;
    this._slideFromPoint = map.project(this._slideFromLatLng);
    this._slideToPoint = map.project(this._slideToLatLng);
  };

  private _slideDetachMap() {
    const map = this._slideListenMap;
    if (!map) return;
    this._slideListenMap = null;
    map.off("zoom viewreset", this._slideReproject);
  }

  private _slideStartLoop() {
    DriftMarker._sliding.add(this);
    if (!DriftMarker._frame) DriftMarker._frame = requestAnimationFrame(DriftMarker._tick);
  }

  private _slideStopLoop() {
    DriftMarker._sliding.delete(this);
    if (DriftMarker._sliding.size === 0 && DriftMarker._frame) {
      cancelAnimationFrame(DriftMarker._frame);
      DriftMarker._frame = 0;
    }
  }

  private _slideSetLatLng(latlng: LatLng) {
    this._slideIsMoving = true;
    try {
      this.setLatLng(latlng);
    } finally {
      this._slideIsMoving = false;
    }
  }

  private _slideRestoreMap() {
    const saved = this._slideSavedInteraction;
    this._slideSavedInteraction = null;
    if (!saved) return;

    const { map } = saved;
    if (saved.dragging) map.dragging.enable();
    if (saved.doubleClickZoom) map.doubleClickZoom.enable();
    map.options.pinchZoom = saved.pinchZoom;
    map.options.scrollWheelZoom = saved.scrollWheelZoom;
  }

  private _slideStep(now: number) {
    const map = this._slideMap;
    if (!map) {
      this.slideCancel();
      return;
    }

    const remaining = this._slideToUntil - now;
    const elapsed = now - this._slideLastStep;
    this._slideLastStep = now;

    // A zoom animation sets the target zoom at once and moves every icon itself, so a point
    // projected at the old zoom unprojects wrongly. Hold the slide while it runs.
    if (remaining > 0 && (map as unknown as MapInternals)._animatingZoom) {
      this._slideToUntil += elapsed;
      this._slideStartLoop();
      return;
    }

    if (remaining <= 0) {
      this._slideSetLatLng(this._slideToLatLng);
      this._slideStopLoop();
      this._slideDetachMap();
      // Restore first so a slide started from a moveend handler keeps its own lock.
      this._slideRestoreMap();
      this.fire("moveend");
      return;
    }

    const percentDone = 1 - remaining / this._slideToDuration;
    const from = this._slideFromPoint;
    const to = this._slideToPoint;
    this._slidePoint.x = from.x + (to.x - from.x) * percentDone;
    this._slidePoint.y = from.y + (to.y - from.y) * percentDone;

    const currLatLng = map.unproject(this._slidePoint);
    this._slideSetLatLng(currLatLng);

    if (this._slideKeepAtCenter) {
      map.panTo(currLatLng, { animate: false });
    }

    this._slideStartLoop();
  }
}

export { DriftMarker };
export default DriftMarker;
