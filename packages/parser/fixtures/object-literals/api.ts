export const api = {
  async load(id: string) {
    return this.fetchOne(id); // sibling member of the same object
  },
  fetchOne(id: string) {
    return id;
  },
  refresh: function () {
    return this.load("1");
  },
};
