Component({
  options: { multipleSlots: true },
  properties: { show: Boolean, title: String },
  data: { mounted: false, shown: false },
  observers: {
    show(on: boolean) {
      if (on) { this.setData({ mounted: true }); setTimeout(() => this.setData({ shown: true }), 30); }
      else if (this.data.mounted) { this.setData({ shown: false }); clearTimeout(this.t); this.t = setTimeout(() => { if (!this.data.show) this.setData({ mounted: false }); }, 380); }
    },
  },
  methods: { close() { this.triggerEvent("close"); }, stop() {}, gone() {} },
});
