Component({
  properties: { still: Boolean, months: Array, index: Number, /** 教务一天几十节，写数字不画点 */ num: Boolean },
  methods: {
    turn(e: any) { if (e.detail.source === "touch") this.triggerEvent("turn", e.detail.current); },
    day(e: any) { this.triggerEvent("day", e.currentTarget.dataset.d); },
  },
});
