import { create } from "./buckets/create.ts";
import { del as deleteBucket } from "./buckets/del.ts";
import { list as listBuckets } from "./buckets/list.ts";
import { del as deleteObject } from "./objects/del.ts";
import { download } from "./objects/download.ts";
import { list as listObjects } from "./objects/list.ts";
import { upload } from "./objects/upload.ts";

export const actions = {
  buckets: {
    list: listBuckets,
    create,
    del: deleteBucket,
  },
  objects: {
    list: listObjects,
    upload,
    download,
    del: deleteObject,
  },
};
