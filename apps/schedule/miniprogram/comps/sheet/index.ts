Component({
  options: { multipleSlots: true },
  properties: { show: Boolean, title: String, still: Boolean },
  data: { mounted: false, shown: false },
  observers: {
    show(on: boolean) {
      clearTimeout(this.t);
      if (this.data.still) { this.setData({ mounted: on, shown: on }); return; }
      if (on) { this.setData({ mounted: true }); this.t = setTimeout(() => this.setData({ shown: true }), 30); }
      else if (this.data.mounted) { this.setData({ shown: false }); this.t = setTimeout(() => { if (!this.data.show) this.setData({ mounted: false }); }, 380); }
    },
  },
  lifetimes: { detached() { clearTimeout(this.t); } },
  methods: { close() { this.triggerEvent("close"); }, stop() {}, gone() {} },
});
