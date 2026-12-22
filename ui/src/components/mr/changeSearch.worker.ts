import { indexChanges, searchChanges } from "./changeIndex";

let index: ReturnType<typeof indexChanges> = [];
self.onmessage = ({ data }) => {
  if (data.files) {
    index = indexChanges(data.files);
    return;
  }
  self.postMessage({ id: data.id, ...searchChanges(index, data.query) });
};
