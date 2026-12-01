import { prisma } from "@/lib/prisma";
import { getJobs } from "@/lib/jobs";
import { wrapUntrustedContent, type UntrustedTextEnvelope } from "@/lib/mcp/sanitize";

export interface SearchJobsMcpInput {
  query?: string;
  category?: string;
  type?: "FIXED" | "HOURLY";
  experienceLevel?: "ENTRY" | "INTERMEDIATE" | "EXPERT";
  skills?: string[];
  minBudget?: number;
  maxBudget?: number;
  sortBy?: "newest" | "budget_high" | "budget_low" | "proposals_low";
  page?: number;
  limit?: number;
}

export interface McpJobSearchItem {
  jobId: string;
  title: UntrustedTextEnvelope;
  descriptionSummary: UntrustedTextEnvelope;
  category: string;
  requiredSkills: string[];
  type: string;
  budget: number | null;
  hourlyMin: number | null;
  hourlyMax: number | null;
  duration: string | null;
  experienceLevel: string;
  proposalsCount: number;
  hasAlreadyApplied: boolean;
  createdAt: string;
}

export async function searchAvailableJobsForMcp(
  freelancerId: string,
  input: SearchJobsMcpInput
): Promise<{
  jobs: McpJobSearchItem[];
  pagination: {
    totalCount: number;
    totalPages: number;
    currentPage: number;
    limit: number;
    hasNextPage: boolean;
  };
}> {
  const page = Math.min(Math.max(input.page ?? 1, 1), 20);
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 20);

  const result = await getJobs({
    search: input.query,
    category: input.category,
    type: input.type,
    experienceLevel: input.experienceLevel,
    skills: input.skills?.join(","),
    minBudget: input.minBudget !== undefined ? String(input.minBudget) : undefined,
    maxBudget: input.maxBudget !== undefined ? String(input.maxBudget) : undefined,
    sortBy: input.sortBy ?? "newest",
    page: String(page),
    limit: String(limit),
  });

  const jobIds = result.data.map((j) => j.id);
  const appliedRows =
    jobIds.length > 0
      ? await prisma.proposal.findMany({
          where: { freelancerId, jobId: { in: jobIds } },
          select: { jobId: true },
        })
      : [];
  const appliedSet = new Set(appliedRows.map((r) => r.jobId));

  const jobs: McpJobSearchItem[] = result.data.map((job) => ({
    jobId: job.id,
    title: wrapUntrustedContent("job.title", job.title, 200),
    descriptionSummary: wrapUntrustedContent("job.description", job.description, 500),
    category: job.category,
    requiredSkills: (job.skills || []).slice(0, 25),
    type: job.type,
    budget: job.budget ?? null,
    hourlyMin: job.hourlyMin ?? null,
    hourlyMax: job.hourlyMax ?? null,
    duration: job.duration ?? null,
    experienceLevel: job.experienceLevel,
    proposalsCount: job.proposalsCount ?? 0,
    hasAlreadyApplied: appliedSet.has(job.id),
    createdAt:
      typeof job.createdAt === "string"
        ? job.createdAt
        : new Date(job.createdAt).toISOString(),
  }));

  return {
    jobs,
    pagination: {
      totalCount: result.pagination.total,
      totalPages: result.pagination.totalPages,
      currentPage: result.pagination.page,
      limit: result.pagination.limit,
      hasNextPage: result.pagination.page < result.pagination.totalPages,
    },
  };
}
