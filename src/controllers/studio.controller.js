import { StudioArtifact } from "../models/StudioArtifact.model.js";
import { Workspace } from "../models/Workspace.model.js";
import { inngest } from "../inngest/client.js";
import { updateStudioOutlineStatus } from "../services/indexer.service.js";
import {
  generateStudyGuideArtifact,
  generateFlashcardsArtifact,
  generateQuizArtifact,
  generateMindMapArtifact,
  generateAudioOverviewArtifact,
} from "../services/ai/index.js";
import { incrementUserUsage } from "../services/usage.service.js";

/**
 * GET /api/studio
 * List all generated artifacts for a workspace.
 */
export async function getStudioArtifacts(req, res) {
  try {
    const { workspaceId, type, sourceId } = req.query;
    const userId = req.user?._id;

    if (!workspaceId) {
      return res.status(400).json({ error: "workspaceId query parameter is required" });
    }

    const workspace = await Workspace.findOne({ workspaceId }).select("isSample userId");
    if (!workspace) {
      return res.status(404).json({ error: "Workspace not found" });
    }

    const isSample = Boolean(workspace.isSample);
    if (!isSample && userId && !workspace.userId.equals(userId)) {
      return res.status(404).json({ error: "Workspace not found" });
    }

    const query = { workspaceId };
    if (!isSample && userId) query.userId = userId;
    if (type) query.type = type;
    if (sourceId) query.sourceId = sourceId;

    const artifacts = await StudioArtifact.find(query).sort({ createdAt: -1 });
    return res.status(200).json({
      success: true,
      count: artifacts.length,
      artifacts,
    });
  } catch (error) {
    console.error("[Studio Controller] getStudioArtifacts error:", error);
    return res.status(500).json({ error: error.message });
  }
}

/**
 * GET /api/studio/:artifactId
 * Get a specific artifact by its artifactId.
 */
export async function getStudioArtifactById(req, res) {
  try {
    const { artifactId } = req.params;
    const userId = req.user?._id;

    const artifact = await StudioArtifact.findOne({ artifactId });
    if (!artifact) {
      return res.status(404).json({ error: "Artifact not found" });
    }

    if (userId && !artifact.userId.equals(userId)) {
      const workspace = await Workspace.findOne({ workspaceId: artifact.workspaceId }).select("isSample");
      if (!workspace?.isSample) {
        return res.status(404).json({ error: "Artifact not found" });
      }
    }

    return res.status(200).json({ success: true, artifact });
  } catch (error) {
    console.error("[Studio Controller] getStudioArtifactById error:", error);
    return res.status(500).json({ error: error.message });
  }
}

/**
 * DELETE /api/studio/:artifactId
 * Delete a specific artifact.
 */
export async function deleteStudioArtifact(req, res) {
  try {
    const { artifactId } = req.params;
    const userId = req.user?._id;

    const query = { artifactId };
    if (userId) query.userId = userId;

    const result = await StudioArtifact.findOneAndDelete(query);
    if (!result) {
      return res.status(404).json({ error: "Artifact not found" });
    }

    return res.status(200).json({
      success: true,
      message: "Artifact deleted successfully",
      artifactId,
    });
  } catch (error) {
    console.error("[Studio Controller] deleteStudioArtifact error:", error);
    return res.status(500).json({ error: error.message });
  }
}

/**
 * POST /api/studio/outline
 * Ensure master outline exists; triggers on-demand extraction if missing/failed.
 */
export async function ensureStudioOutline(req, res) {
  try {
    const { workspaceId, sourceId } = req.body;
    const userId = req.user?._id;

    if (!workspaceId || !sourceId) {
      return res.status(400).json({ error: "workspaceId and sourceId are required" });
    }

    const query = { workspaceId };
    if (userId) query.userId = userId;

    const workspace = await Workspace.findOne(query);
    if (!workspace) {
      return res.status(404).json({ error: "Workspace not found" });
    }

    const effectiveUserId = userId || workspace.userId;

    const source = workspace.sources.find(
      (s) => s.sourceId === sourceId || s._id?.toString() === sourceId
    );
    if (!source) {
      return res.status(404).json({ error: "Source not found in workspace" });
    }

    const status = source.studioOutlineStatus || "NOT_STARTED";

    if (status === "COMPLETED" && source.summaryOutline?.chapters?.length > 0) {
      return res.status(200).json({
        status: "COMPLETED",
        sourceId: source.sourceId,
        title: source.title,
        chapterCount: source.summaryOutline.chapters.length,
        outline: source.summaryOutline,
      });
    }

    if (status === "PROCESSING") {
      return res.status(202).json({
        status: "PROCESSING",
        message: "Studio outline extraction is currently in progress",
        sourceId: source.sourceId,
      });
    }

    // Trigger on-demand outline extraction for NOT_STARTED or FAILED
    console.log(
      `[Studio Controller] Triggering on-demand outline extraction for source ${source.sourceId} ("${source.title}")...`
    );
    await updateStudioOutlineStatus(workspaceId, effectiveUserId, source.sourceId, "PROCESSING");

    await inngest.send({
      name: "studio/outline.requested",
      data: {
        workspaceId,
        userId: effectiveUserId.toString(),
        sourceId: source.sourceId,
        type: source.sourceType,
        url: source.sourceUrl,
        filePath: source.sourceUrl,
        originalName: source.title,
      },
    });

    return res.status(202).json({
      status: "PROCESSING",
      message: "Studio outline extraction started on-demand",
      sourceId: source.sourceId,
    });
  } catch (error) {
    console.error("[Studio Controller] ensureStudioOutline error:", error);
    return res.status(500).json({ error: error.message });
  }
}

/**
 * Helper to resolve workspace and verified source with completed outline
 */
async function resolveWorkspaceAndSource(workspaceId, sourceId, userId) {
  if (!workspaceId) {
    throw new Error("workspaceId is required");
  }
  const query = { workspaceId };
  if (userId) query.userId = userId;

  const workspace = await Workspace.findOne(query);
  if (!workspace) {
    throw new Error("Workspace not found");
  }

  let source = null;
  if (sourceId) {
    source = workspace.sources.find((s) => s.sourceId === sourceId || s._id?.toString() === sourceId);
    if (!source) {
      throw new Error("Source not found in workspace");
    }
  } else {
    // Default to the first source with completed outline or first source in workspace
    source =
      workspace.sources.find(
        (s) => s.studioOutlineStatus === "COMPLETED" && s.summaryOutline?.chapters?.length > 0
      ) || workspace.sources[0];
  }

  if (!source) {
    throw new Error("No source found in workspace");
  }

  const status = source.studioOutlineStatus || "NOT_STARTED";
  const effectiveUserId = userId || workspace.userId;

  // 1. If currently processing, do NOT re-run; notify client with 202
  if (status === "PROCESSING") {
    const error = new Error("Summarization is currently in progress. Please wait a moment.");
    error.statusCode = 202;
    error.status = "PROCESSING";
    error.sourceId = source.sourceId;
    throw error;
  }

  // 2. If FAILED or NOT_STARTED or missing outline, auto-trigger extraction pipeline
  if (status === "FAILED" || status === "NOT_STARTED" || !source.summaryOutline?.chapters?.length) {
    console.log(
      `[Studio Controller] Auto-triggering outline extraction for source ${source.sourceId} ("${source.title}") with status '${status}'...`
    );
    await updateStudioOutlineStatus(workspaceId, effectiveUserId, source.sourceId, "PROCESSING");

    await inngest.send({
      name: "studio/outline.requested",
      data: {
        workspaceId,
        userId: effectiveUserId.toString(),
        sourceId: source.sourceId,
        type: source.sourceType,
        url: source.sourceUrl,
        filePath: source.sourceUrl,
        originalName: source.title,
      },
    });

    const error = new Error("Summarization has been initiated in the background. Please wait a moment.");
    error.statusCode = 202;
    error.status = "PROCESSING";
    error.sourceId = source.sourceId;
    throw error;
  }

  return { workspace, source, effectiveUserId };
}


async function verifyRegenerationTarget({ artifactId, workspaceId, userId, type }) {
  if (!artifactId) return;
  const existing = await StudioArtifact.findOne({ artifactId, workspaceId, userId, type }).select("_id");
  if (!existing) {
    const error = new Error("Artifact not found for regeneration");
    error.statusCode = 404;
    throw error;
  }
}

async function upsertStudioArtifact({
  artifactId,
  workspaceId,
  userId,
  sourceId,
  type,
  title,
  customPrompt = null,
  data,
  metadata,
  extraFields = {},
}) {
  if (artifactId) {
    const updated = await StudioArtifact.findOneAndUpdate(
      { artifactId, workspaceId, userId, type },
      {
        $set: {
          sourceId,
          title,
          customPrompt,
          data,
          metadata,
          ...extraFields,
        },
      },
      { returnDocument: "after" }
    );
    if (!updated) {
      const error = new Error("Artifact not found for regeneration");
      error.statusCode = 404;
      throw error;
    }
    return { artifact: updated, isUpdate: true };
  }

  const created = await StudioArtifact.create({
    workspaceId,
    userId,
    sourceId,
    type,
    title,
    customPrompt,
    data,
    metadata,
    ...extraFields,
  });
  return { artifact: created, isUpdate: false };
}

/**
 * POST /api/studio/study-guide
 * Generate and save Study Guide artifact.
 */
export async function generateStudyGuide(req, res) {
  try {
    const { workspaceId, sourceId, artifactId, userPrompt, title, options } = req.body;
    const userId = req.user?._id;
    const normalizedPrompt = typeof userPrompt === "string" && userPrompt.trim() ? userPrompt.trim() : null;

    const { workspace, source, effectiveUserId } = await resolveWorkspaceAndSource(workspaceId, sourceId, userId);
    await verifyRegenerationTarget({ artifactId, workspaceId, userId: effectiveUserId, type: "study_guide" });

    const studyGuideData = await generateStudyGuideArtifact({
      userPrompt: normalizedPrompt || undefined,
      sourceTitle: source.title,
      sourceType: source.sourceType,
      summaryOutline: source.summaryOutline,
      workspaceTitle: workspace.title,
      options: options || {},
    });

    const { artifact, isUpdate } = await upsertStudioArtifact({
      artifactId,
      workspaceId,
      userId: effectiveUserId,
      sourceId: source.sourceId,
      type: "study_guide",
      title: title || studyGuideData.title || `${source.title} Study Guide`,
      customPrompt: normalizedPrompt,
      data: studyGuideData,
      metadata: {
        sourceTitle: source.title,
        sourceType: source.sourceType,
        chapterCount: source.summaryOutline.chapters.length,
      },
    });

    if (!workspace.isSample) {
      await incrementUserUsage(effectiveUserId, "studyGuides", 1);
    }

    return res.status(isUpdate ? 200 : 201).json({
      success: true,
      message: isUpdate ? "Study guide regenerated successfully" : "Study guide generated successfully",
      artifact,
    });
  } catch (error) {
    if (error.statusCode === 202) {
      return res.status(202).json({
        success: false,
        status: error.status || "PROCESSING",
        message: error.message,
        sourceId: error.sourceId,
      });
    }
    console.error("[Studio Controller] generateStudyGuide error:", error);
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
}

/**
 * POST /api/studio/flashcards
 * Generate and save Flashcards deck artifact.
 */
export async function generateFlashcards(req, res) {
  try {
    const { workspaceId, sourceId, artifactId, userPrompt, title, cardCount, options } = req.body;
    const userId = req.user?._id;
    const normalizedPrompt = typeof userPrompt === "string" && userPrompt.trim() ? userPrompt.trim() : null;

    const { workspace, source, effectiveUserId } = await resolveWorkspaceAndSource(workspaceId, sourceId, userId);
    await verifyRegenerationTarget({ artifactId, workspaceId, userId: effectiveUserId, type: "flashcards" });

    const cardOptions = {
      ...(options || {}),
      cardCount: cardCount || options?.cardCount || 15,
    };

    const flashcardData = await generateFlashcardsArtifact({
      userPrompt: normalizedPrompt || undefined,
      sourceTitle: source.title,
      sourceType: source.sourceType,
      summaryOutline: source.summaryOutline,
      workspaceTitle: workspace.title,
      options: cardOptions,
    });

    const { artifact, isUpdate } = await upsertStudioArtifact({
      artifactId,
      workspaceId,
      userId: effectiveUserId,
      sourceId: source.sourceId,
      type: "flashcards",
      title: title || flashcardData.deckTitle || `${source.title} Flashcards`,
      customPrompt: normalizedPrompt,
      data: flashcardData,
      metadata: {
        sourceTitle: source.title,
        sourceType: source.sourceType,
        totalCards: flashcardData.cards?.length || 0,
      },
    });

    if (!workspace.isSample) {
      await incrementUserUsage(effectiveUserId, "flashcards", 1);
    }

    return res.status(isUpdate ? 200 : 201).json({
      success: true,
      message: isUpdate ? "Flashcards regenerated successfully" : "Flashcards generated successfully",
      artifact,
    });
  } catch (error) {
    if (error.statusCode === 202) {
      return res.status(202).json({
        success: false,
        status: error.status || "PROCESSING",
        message: error.message,
        sourceId: error.sourceId,
      });
    }
    console.error("[Studio Controller] generateFlashcards error:", error);
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
}

/**
 * POST /api/studio/quiz
 * Generate and save interactive Quiz artifact.
 */
export async function generateQuiz(req, res) {
  try {
    const { workspaceId, sourceId, artifactId, userPrompt, title, questionCount, difficulty, options } = req.body;
    const userId = req.user?._id;
    const normalizedPrompt = typeof userPrompt === "string" && userPrompt.trim() ? userPrompt.trim() : null;

    const { workspace, source, effectiveUserId } = await resolveWorkspaceAndSource(workspaceId, sourceId, userId);
    await verifyRegenerationTarget({ artifactId, workspaceId, userId: effectiveUserId, type: "quiz" });

    const quizOptions = {
      ...(options || {}),
      questionCount: questionCount || options?.questionCount || 10,
      difficulty: difficulty || options?.difficulty || "medium",
    };

    const quizData = await generateQuizArtifact({
      userPrompt: normalizedPrompt || undefined,
      sourceTitle: source.title,
      sourceType: source.sourceType,
      summaryOutline: source.summaryOutline,
      workspaceTitle: workspace.title,
      options: quizOptions,
    });

    const { artifact, isUpdate } = await upsertStudioArtifact({
      artifactId,
      workspaceId,
      userId: effectiveUserId,
      sourceId: source.sourceId,
      type: "quiz",
      title: title || quizData.quizTitle || `${source.title} Quiz`,
      customPrompt: normalizedPrompt,
      data: quizData,
      metadata: {
        sourceTitle: source.title,
        sourceType: source.sourceType,
        questionCount: quizData.questions?.length || 0,
        difficulty: quizOptions.difficulty,
      },
    });

    if (!workspace.isSample) {
      await incrementUserUsage(effectiveUserId, "quizzes", 1);
    }

    return res.status(isUpdate ? 200 : 201).json({
      success: true,
      message: isUpdate ? "Quiz regenerated successfully" : "Quiz generated successfully",
      artifact,
    });
  } catch (error) {
    if (error.statusCode === 202) {
      return res.status(202).json({
        success: false,
        status: error.status || "PROCESSING",
        message: error.message,
        sourceId: error.sourceId,
      });
    }
    console.error("[Studio Controller] generateQuiz error:", error);
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
}

/**
 * POST /api/studio/mindmap
 * Generate and save Mind Map tree artifact.
 */
export async function generateMindMap(req, res) {
  try {
    const { workspaceId, sourceId, artifactId, userPrompt, title, options } = req.body;
    const userId = req.user?._id;
    const normalizedPrompt = typeof userPrompt === "string" && userPrompt.trim() ? userPrompt.trim() : null;

    const { workspace, source, effectiveUserId } = await resolveWorkspaceAndSource(workspaceId, sourceId, userId);
    await verifyRegenerationTarget({ artifactId, workspaceId, userId: effectiveUserId, type: "mindmap" });

    const mindmapData = await generateMindMapArtifact({
      userPrompt: normalizedPrompt || undefined,
      sourceTitle: source.title,
      sourceType: source.sourceType,
      summaryOutline: source.summaryOutline,
      workspaceTitle: workspace.title,
      options: options || {},
    });

    const { artifact, isUpdate } = await upsertStudioArtifact({
      artifactId,
      workspaceId,
      userId: effectiveUserId,
      sourceId: source.sourceId,
      type: "mindmap",
      title: title || mindmapData.mapTitle || `${source.title} Mind Map`,
      customPrompt: normalizedPrompt,
      data: mindmapData,
      metadata: {
        sourceTitle: source.title,
        sourceType: source.sourceType,
        branchCount: mindmapData.rootNode?.branches?.length || 0,
      },
    });

    if (!workspace.isSample) {
      await incrementUserUsage(effectiveUserId, "mindmaps", 1);
    }

    return res.status(isUpdate ? 200 : 201).json({
      success: true,
      message: isUpdate ? "Mind map regenerated successfully" : "Mind map generated successfully",
      artifact,
    });
  } catch (error) {
    if (error.statusCode === 202) {
      return res.status(202).json({
        success: false,
        status: error.status || "PROCESSING",
        message: error.message,
        sourceId: error.sourceId,
      });
    }
    console.error("[Studio Controller] generateMindMap error:", error);
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
}

/**
 * POST /api/studio/audio-overview
 * Generate and save 2-host podcast Audio Overview script.
 */
export async function generateAudioOverview(req, res) {
  try {
    const { workspaceId, sourceId, artifactId, userPrompt, title, options } = req.body;
    const userId = req.user?._id;
    const normalizedPrompt = typeof userPrompt === "string" && userPrompt.trim() ? userPrompt.trim() : null;

    const { workspace, source, effectiveUserId } = await resolveWorkspaceAndSource(workspaceId, sourceId, userId);
    await verifyRegenerationTarget({ artifactId, workspaceId, userId: effectiveUserId, type: "audio_overview" });

    const audioData = await generateAudioOverviewArtifact({
      userPrompt: normalizedPrompt || undefined,
      sourceTitle: source.title,
      sourceType: source.sourceType,
      summaryOutline: source.summaryOutline,
      workspaceTitle: workspace.title,
      options: options || {},
    });

    const resolvedAudioFormat =
      audioData.audioFormat || options?.audioFormat || options?.podcastType || options?.type || "conversational deep-dive";
    const resolvedAudioMood =
      audioData.audioMood || options?.audioMood || options?.mood || options?.vibe || "engaging & lively";

    const { artifact, isUpdate } = await upsertStudioArtifact({
      artifactId,
      workspaceId,
      userId: effectiveUserId,
      sourceId: source.sourceId,
      type: "audio_overview",
      title: title || audioData.episodeTitle || `${source.title} Audio Overview`,
      customPrompt: normalizedPrompt,
      data: audioData,
      extraFields: {
        audioStatus: "pending",
        audioUrl: null,
        audioError: null,
      },
      metadata: {
        sourceTitle: source.title,
        sourceType: source.sourceType,
        targetMinutes: Number(options?.length) === 3 ? 3 : 5,
        audioFormat: resolvedAudioFormat,
        audioMood: resolvedAudioMood,
        dialogueTurns: audioData.dialogue?.length || 0,
        durationMinutesEstimate: audioData.durationMinutesEstimate || (Number(options?.length) === 3 ? 3 : 5),
      },
    });

    if (!workspace.isSample) {
      await incrementUserUsage(effectiveUserId, "audioOverviews", 1);
    }

    // Dispatch async audio synthesis background job
    await inngest.send({
      name: "studio/audio.synthesize.requested",
      data: {
        artifactId: artifact._id.toString(),
      },
    });

    return res.status(isUpdate ? 200 : 201).json({
      success: true,
      message: isUpdate
        ? "Audio overview script regenerated successfully"
        : "Audio overview script generated successfully",
      artifact,
    });
  } catch (error) {
    if (error.statusCode === 202) {
      return res.status(202).json({
        success: false,
        status: error.status || "PROCESSING",
        message: error.message,
        sourceId: error.sourceId,
      });
    }
    console.error("[Studio Controller] generateAudioOverview error:", error);
    return res.status(error.statusCode || 400).json({ error: error.message });
  }
}


