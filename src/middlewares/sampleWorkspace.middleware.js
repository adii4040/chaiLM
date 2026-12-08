import { promises as fs } from "node:fs";
import { Workspace } from "../models/Workspace.model.js";
import { StudioArtifact } from "../models/StudioArtifact.model.js";

/**
 * Rejects any mutating operation targeting a read-only global sample workspace.
 * Resolves workspaceId from req.params, req.body, req.query, or via req.params.artifactId.
 */
export async function blockSampleWorkspaceMutation(req, res, next) {
  try {
    let workspaceId =
      req.params?.workspaceId ||
      req.body?.workspaceId ||
      req.query?.workspaceId;

    if (!workspaceId && req.params?.artifactId) {
      const artifact = await StudioArtifact.findOne({
        artifactId: req.params.artifactId,
      }).select("workspaceId");
      workspaceId = artifact?.workspaceId;
    }

    if (!workspaceId) {
      return next();
    }

    const workspace = await Workspace.findOne({ workspaceId }).select("isSample");
    if (workspace?.isSample) {
      if (req.file?.path) {
        try {
          await fs.unlink(req.file.path);
        } catch {
          // Ignore cleanup errors if temp file is already gone
        }
      }
      return res.status(403).json({
        error: "Sample workspace is read-only. Create your own workspace to make changes.",
      });
    }

    return next();
  } catch (error) {
    console.error("[Sample Workspace Guard] Error:", error);
    return res.status(500).json({ error: "Failed to verify workspace permissions" });
  }
}
