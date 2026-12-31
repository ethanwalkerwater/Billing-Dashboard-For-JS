Component({
  properties: { still: Boolean, weeks: Array, index: Number, pick: Boolean },
  methods: {
    turn(e: any) { if (e.detail.source === "touch") this.triggerEvent("turn", e.detail.current); },
    day(e: any) { if (!e.currentTarget.dataset.off) this.triggerEvent("day", e.currentTarget.dataset.d); },
  },
});
