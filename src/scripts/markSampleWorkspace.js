import "dotenv/config";
import mongoose from "mongoose";
import connectDb from "../db/db.js";
import { Workspace } from "../models/Workspace.model.js";

const [, , workspaceId, flagArg] = process.argv;

if (!workspaceId) {
  console.error("Usage: node src/scripts/markSampleWorkspace.js <workspaceId> [true|false]");
  process.exit(1);
}

const isSample = flagArg === undefined ? true : flagArg === "true";

async function run() {
  await connectDb();
  const updated = await Workspace.findOneAndUpdate(
    { workspaceId },
    { $set: { isSample } },
    { returnDocument: "after" }
  );

  if (!updated) {
    console.error(`Workspace '${workspaceId}' not found.`);
    process.exit(1);
  }

  console.log(`Workspace '${updated.title}' (${updated.workspaceId}) isSample = ${updated.isSample}`);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error("Failed to update sample workspace flag:", err);
  process.exit(1);
});
