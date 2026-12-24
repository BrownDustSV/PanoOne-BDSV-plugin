import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

export async function loadSchemas(host) {
  const require = createRequire(join(host, "service-runtime/package.json"));
  const Ajv2020 = require("ajv/dist/2020.js");
  const validator = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false, allowUnionTypes: true });
  const read = async name => JSON.parse(await readFile(join(host, "schemas", name), "utf8"));
  for (const file of ["ppp-1.json", "record-1.json", "fetch-plan-1.json"]) validator.addSchema(await read(file));
  const { methods } = await read("ppp-1.catalog.json");
  const check = (id, value) => {
    const validate = validator.getSchema("urn:panoone:schema:" + id);
    assert(validate, id);
    assert(validate(value), validator.errorsText(validate.errors));
  };
  return {
    message: (direction, message) => check("ppp-1", message),
    record: row => check("record-1", row),
    result(method, result) {
      const { result: schema } = methods.find(entry => entry.name === method);
      check("ppp-1#/$defs/results/" + schema, result);
    },
  };
}
