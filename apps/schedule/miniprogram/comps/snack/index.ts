Component({
  properties: { lift: { type: Number, value: 40 } },
  data: { on: false, text: "", action: "", bad: false },
  methods: {
    show(o: { text: string; bad?: boolean; action?: string; run?: () => void }) {
      this.run = o.run;
      this.setData({ on: true, text: o.text, bad: !!o.bad, action: o.action ?? "" });
      clearTimeout(this.t);
      this.t = setTimeout(() => this.setData({ on: false }), o.action ? 6000 : 3200);
    },
    act() { this.setData({ on: false }); this.run?.(); },
  },
});
