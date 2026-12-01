import { ContractStatus, ProposalStatus, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  sanitizeUntrustedText,
  wrapUntrustedContent,
  type UntrustedTextEnvelope,
} from "@/lib/mcp/sanitize";

export interface McpRecommendedJobItem {
  jobId: string;
  title: UntrustedTextEnvelope;
  descriptionSummary: UntrustedTextEnvelope;
  category: string;
  requiredSkills: string[];
  type: string;
  budget: number | null;
  hourlyMin: number | null;
  hourlyMax: number | null;
  experienceLevel: string;
  proposalsCount: number;
  matchingSkills: string[];
  missingSkills: string[];
  matchScore: number;
  scoreBreakdown: {
    skillScore: number;
    rateBudgetScore: number;
    experiencePortfolioScore: number;
    clientFreshnessScore: number;
    competitionScore: number;
  };
  matchReasons: string[];
  createdAt: string;
}

export async function getJobRecommendationsForMcp(
  freelancerId: string,
  options?: { limit?: number; excludeApplied?: boolean }
): Promise<{
  recommendations: McpRecommendedJobItem[];
  scoreNotice: string;
}> {
  const limit = Math.min(Math.max(options?.limit ?? 6, 1), 15);
  const excludeApplied = options?.excludeApplied !== false;

  const freelancer = await prisma.user.findUnique({
    where: { id: freelancerId },
    select: {
      role: true,
      skills: true,
      hourlyRate: true,
      experience: true,
      title: true,
      bio: true,
      portfolioProjects: true,
    },
  });

  if (!freelancer || freelancer.role !== Role.FREELANCER) {
    return {
      recommendations: [],
      scoreNotice:
        "matchScore reflects profile-to-job alignment only and is not a hiring probability.",
    };
  }

  const existingProposals = await prisma.proposal.findMany({
    where: { freelancerId },
    select: { jobId: true },
  });
  const appliedJobIds = existingProposals.map((p) => p.jobId);

  const now = new Date();
  const candidateJobs = await prisma.job.findMany({
    where: {
      status: "OPEN",
      ...(excludeApplied && appliedJobIds.length > 0
        ? { id: { notIn: appliedJobIds } }
        : {}),
      OR: [
        { expiresAt: null },
        { expiresAt: { isSet: false } },
        { expiresAt: { gt: now } },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 60,
    select: {
      id: true,
      title: true,
      description: true,
      category: true,
      skills: true,
      type: true,
      budget: true,
      hourlyMin: true,
      hourlyMax: true,
      experienceLevel: true,
      proposalsCount: true,
      clientId: true,
      createdAt: true,
    },
  });

  const clientIds = Array.from(
    new Set(
      candidateJobs
        .map((j) => j.clientId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    )
  );

  // Live client contract counts (never use unreliable Job.clientSpent / Job.clientRating snapshots)
  const clientContractsMap = new Map<string, number>();
  if (clientIds.length > 0 && prisma.contract?.groupBy) {
    try {
      const grouped = await prisma.contract.groupBy({
        by: ["clientId"],
        where: { clientId: { in: clientIds } },
        _count: { id: true },
      });
      for (const row of grouped) {
        clientContractsMap.set(row.clientId, row._count.id);
      }
    } catch {
      // Fall back to 0 if unavailable
    }
  }

  const normalizedFreelancerSkills = new Set(
    (freelancer.skills || []).map((s) => s.toLowerCase().trim()).filter(Boolean)
  );
  const portfolioSkills = new Set(
    (freelancer.portfolioProjects || [])
      .flatMap((p) => p.skills || [])
      .map((s) => s.toLowerCase().trim())
      .filter(Boolean)
  );
  const titleBio = `${freelancer.title || ""} ${freelancer.bio || ""}`.toLowerCase();
  const expLower = (freelancer.experience || "").toLowerCase();

  const scored: McpRecommendedJobItem[] = candidateJobs.map((job) => {
    const jobSkills = job.skills || [];
    const matchingSkills: string[] = [];
    const missingSkills: string[] = [];

    for (const skill of jobSkills) {
      if (normalizedFreelancerSkills.has(skill.toLowerCase().trim())) {
        matchingSkills.push(skill);
      } else {
        missingSkills.push(skill);
      }
    }

    // 1. Skill Overlap (0-40)
    let skillScore = 0;
    if (jobSkills.length > 0 && normalizedFreelancerSkills.size > 0) {
      skillScore = Math.round((matchingSkills.length / jobSkills.length) * 40);
    }

    // 2. Rate / Budget Compatibility (0-20)
    let rateBudgetScore = 10; // Neutral default when hourlyRate is unset
    if (freelancer.hourlyRate && freelancer.hourlyRate > 0) {
      if (job.type === "HOURLY" && (job.hourlyMin || job.hourlyMax)) {
        const min = job.hourlyMin ?? 0;
        const max = job.hourlyMax ?? Number.MAX_SAFE_INTEGER;
        if (freelancer.hourlyRate >= min && freelancer.hourlyRate <= max) {
          rateBudgetScore = 20;
        } else if (
          freelancer.hourlyRate <= max * 1.25 &&
          freelancer.hourlyRate >= min * 0.75
        ) {
          rateBudgetScore = 12;
        } else {
          rateBudgetScore = 4;
        }
      } else if (job.type === "FIXED" && job.budget && job.budget > 0) {
        rateBudgetScore = job.budget >= freelancer.hourlyRate * 5 ? 18 : 10;
      }
    }

    // 3. Experience & Portfolio Relevance (0-20)
    let experiencePortfolioScore = 0;
    if (
      (job.experienceLevel === "ENTRY" &&
        (expLower.includes("entry") || expLower.includes("1-"))) ||
      (job.experienceLevel === "INTERMEDIATE" &&
        (expLower.includes("intermediate") || expLower.includes("3-"))) ||
      (job.experienceLevel === "EXPERT" &&
        (expLower.includes("senior") ||
          expLower.includes("expert") ||
          expLower.includes("5+")))
    ) {
      experiencePortfolioScore += 10;
    }
    const portfolioOverlap = jobSkills.some((s) =>
      portfolioSkills.has(s.toLowerCase().trim())
    );
    if (portfolioOverlap || titleBio.includes(job.category.toLowerCase())) {
      experiencePortfolioScore += 10;
    }

    // 4. Client Live Activity & Job Freshness (0-10)
    let clientFreshnessScore = 0;
    const priorContracts = job.clientId
      ? clientContractsMap.get(job.clientId) ?? 0
      : 0;
    if (priorContracts > 0) clientFreshnessScore += 5;
    const ageDays =
      (now.getTime() - job.createdAt.getTime()) / (1000 * 60 * 60 * 24);
    if (ageDays <= 3) clientFreshnessScore += 5;
    else if (ageDays <= 14) clientFreshnessScore += 3;

    // 5. Competition Adjustment (0-10)
    const count = job.proposalsCount ?? 0;
    const competitionScore = count < 5 ? 10 : count < 15 ? 6 : 2;

    const matchScore = Math.min(
      100,
      skillScore +
        rateBudgetScore +
        experiencePortfolioScore +
        clientFreshnessScore +
        competitionScore
    );

    const matchReasons: string[] = [];
    if (matchingSkills.length > 0) {
      matchReasons.push(
        `Matches ${matchingSkills.length}/${jobSkills.length} required skills (${matchingSkills.slice(0, 3).join(", ")})`
      );
    }
    if (rateBudgetScore >= 18) {
      matchReasons.push("Compensation aligns with your profile rate");
    }
    if (experiencePortfolioScore >= 10) {
      matchReasons.push(`Relevant to your ${job.experienceLevel.toLowerCase()} background`);
    }
    if (count < 5) {
      matchReasons.push(`Low current competition (${count} proposals)`);
    }
    if (matchReasons.length === 0) {
      matchReasons.push("Open marketplace opportunity");
    }

    return {
      jobId: job.id,
      title: wrapUntrustedContent("job.title", job.title, 200),
      descriptionSummary: wrapUntrustedContent(
        "job.description",
        job.description,
        400
      ),
      category: job.category,
      requiredSkills: jobSkills.slice(0, 25),
      type: job.type,
      budget: job.budget ?? null,
      hourlyMin: job.hourlyMin ?? null,
      hourlyMax: job.hourlyMax ?? null,
      experienceLevel: job.experienceLevel,
      proposalsCount: count,
      matchingSkills,
      missingSkills,
      matchScore,
      scoreBreakdown: {
        skillScore,
        rateBudgetScore,
        experiencePortfolioScore,
        clientFreshnessScore,
        competitionScore,
      },
      matchReasons,
      createdAt: job.createdAt.toISOString(),
    };
  });

  scored.sort((a, b) => {
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  return {
    recommendations: scored.slice(0, limit),
    scoreNotice:
      "matchScore reflects profile-to-job alignment only and is not a hiring probability.",
  };
}

async function fetchOpenNonExpiredJob(jobId: string) {
  const now = new Date();
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    select: {
      id: true,
      title: true,
      description: true,
      category: true,
      skills: true,
      type: true,
      budget: true,
      hourlyMin: true,
      hourlyMax: true,
      duration: true,
      experienceLevel: true,
      proposalsCount: true,
      status: true,
      expiresAt: true,
      clientId: true,
      createdAt: true,
    },
  });

  if (!job || job.status !== "OPEN") {
    return null;
  }
  if (job.expiresAt && job.expiresAt <= now) {
    return null;
  }
  return job;
}

export async function analyzeJobMatchForMcp(
  freelancerId: string,
  jobId: string
): Promise<
  | {
      found: false;
    }
  | {
      found: true;
      jobSummary: {
        jobId: string;
        title: UntrustedTextEnvelope;
        descriptionSummary: UntrustedTextEnvelope;
        category: string;
        type: string;
        budget: number | null;
        hourlyMin: number | null;
        hourlyMax: number | null;
        experienceLevel: string;
        proposalsCount: number;
        hasAlreadyApplied: boolean;
      };
      matchingSkills: string[];
      missingSkills: string[];
      experienceAlignment: string;
      budgetRateAlignment: string;
      strengths: string[];
      potentialConcerns: string[];
      matchScore: number;
      scoreBreakdown: McpRecommendedJobItem["scoreBreakdown"];
      practicalRecommendations: string[];
      scoreNotice: string;
    }
> {
  const [job, freelancer, existingProposal] = await Promise.all([
    fetchOpenNonExpiredJob(jobId),
    prisma.user.findUnique({
      where: { id: freelancerId },
      select: {
        role: true,
        skills: true,
        hourlyRate: true,
        experience: true,
        title: true,
        bio: true,
        portfolioProjects: true,
      },
    }),
    prisma.proposal.findUnique({
      where: { jobId_freelancerId: { jobId, freelancerId } },
      select: { id: true, status: true },
    }),
  ]);

  if (!job || !freelancer || freelancer.role !== Role.FREELANCER) {
    return { found: false };
  }

  const normalizedSkills = new Set(
    (freelancer.skills || []).map((s) => s.toLowerCase().trim()).filter(Boolean)
  );
  const portfolioSkills = new Set(
    (freelancer.portfolioProjects || [])
      .flatMap((p) => p.skills || [])
      .map((s) => s.toLowerCase().trim())
      .filter(Boolean)
  );

  const jobSkills = job.skills || [];
  const matchingSkills: string[] = [];
  const missingSkills: string[] = [];
  for (const s of jobSkills) {
    if (normalizedSkills.has(s.toLowerCase().trim())) {
      matchingSkills.push(s);
    } else {
      missingSkills.push(s);
    }
  }

  const skillScore =
    jobSkills.length > 0 && normalizedSkills.size > 0
      ? Math.round((matchingSkills.length / jobSkills.length) * 40)
      : 0;

  let rateBudgetScore = 10;
  let budgetRateAlignment = "Profile hourly rate is not set; unable to compare directly.";
  if (freelancer.hourlyRate && freelancer.hourlyRate > 0) {
    if (job.type === "HOURLY" && (job.hourlyMin || job.hourlyMax)) {
      const min = job.hourlyMin ?? 0;
      const max = job.hourlyMax ?? Number.MAX_SAFE_INTEGER;
      if (freelancer.hourlyRate >= min && freelancer.hourlyRate <= max) {
        rateBudgetScore = 20;
        budgetRateAlignment = `Your $${freelancer.hourlyRate}/hr rate falls within the job's $${min}–$${max}/hr range.`;
      } else if (freelancer.hourlyRate > max) {
        rateBudgetScore = freelancer.hourlyRate <= max * 1.25 ? 12 : 4;
        budgetRateAlignment = `Your $${freelancer.hourlyRate}/hr rate is above the posted $${min}–$${max}/hr range.`;
      } else {
        rateBudgetScore = 16;
        budgetRateAlignment = `Your $${freelancer.hourlyRate}/hr rate is below the posted $${min}–$${max}/hr range.`;
      }
    } else if (job.type === "FIXED" && job.budget && job.budget > 0) {
      rateBudgetScore = job.budget >= freelancer.hourlyRate * 5 ? 18 : 10;
      budgetRateAlignment = `Fixed budget is $${job.budget} compared against your $${freelancer.hourlyRate}/hr baseline.`;
    } else {
      budgetRateAlignment = "Job compensation range is not specified.";
    }
  }

  const expLower = (freelancer.experience || "").toLowerCase();
  const titleBio = `${freelancer.title || ""} ${freelancer.bio || ""}`.toLowerCase();
  let experiencePortfolioScore = 0;
  let experienceAlignment = "Profile experience is not specified or differs from job level.";

  if (
    (job.experienceLevel === "ENTRY" &&
      (expLower.includes("entry") || expLower.includes("1-"))) ||
    (job.experienceLevel === "INTERMEDIATE" &&
      (expLower.includes("intermediate") || expLower.includes("3-"))) ||
    (job.experienceLevel === "EXPERT" &&
      (expLower.includes("senior") ||
        expLower.includes("expert") ||
        expLower.includes("5+")))
  ) {
    experiencePortfolioScore += 10;
    experienceAlignment = `Your profile experience aligns with ${job.experienceLevel.toLowerCase()} expectations.`;
  }

  if (
    jobSkills.some((s) => portfolioSkills.has(s.toLowerCase().trim())) ||
    titleBio.includes(job.category.toLowerCase())
  ) {
    experiencePortfolioScore += 10;
  }

  let clientContracts = 0;
  if (job.clientId) {
    clientContracts = await prisma.contract.count({
      where: { clientId: job.clientId },
    });
  }
  const ageDays = (Date.now() - job.createdAt.getTime()) / (1000 * 60 * 60 * 24);
  const clientFreshnessScore =
    (clientContracts > 0 ? 5 : 0) + (ageDays <= 3 ? 5 : ageDays <= 14 ? 3 : 0);
  const count = job.proposalsCount ?? 0;
  const competitionScore = count < 5 ? 10 : count < 15 ? 6 : 2;

  const matchScore = Math.min(
    100,
    skillScore +
      rateBudgetScore +
      experiencePortfolioScore +
      clientFreshnessScore +
      competitionScore
  );

  const strengths: string[] = [];
  if (matchingSkills.length > 0) {
    strengths.push(`Direct skill match on ${matchingSkills.join(", ")}.`);
  }
  if (rateBudgetScore >= 18) {
    strengths.push("Compensation aligns well with your hourly rate.");
  }
  if (count < 5) {
    strengths.push(`Early application window (${count} proposals so far).`);
  }
  if (clientContracts > 0) {
    strengths.push(`Client has ${clientContracts} recorded contract(s) on WorkPulse.`);
  }

  const potentialConcerns: string[] = [];
  if (missingSkills.length > 0) {
    potentialConcerns.push(`Missing listed skills: ${missingSkills.join(", ")}.`);
  }
  if (rateBudgetScore <= 10 && freelancer.hourlyRate) {
    potentialConcerns.push("Posted budget/rate may be tight relative to your rate.");
  }
  if (count >= 15) {
    potentialConcerns.push(`Higher competition (${count} proposals already submitted).`);
  }
  if (existingProposal) {
    potentialConcerns.push(`You have already applied (status: ${existingProposal.status}).`);
  }

  const practicalRecommendations: string[] = [];
  if (matchingSkills.length > 0) {
    practicalRecommendations.push(
      `Lead your proposal with concrete deliverables using ${matchingSkills.slice(0, 3).join(", ")}.`
    );
  }
  if (missingSkills.length > 0) {
    practicalRecommendations.push(
      `Clarify transferable experience or how you will handle ${missingSkills.slice(0, 2).join(", ")}.`
    );
  }
  practicalRecommendations.push(
    "Confirm scope, timeline, and acceptance criteria before committing to a fixed price."
  );

  return {
    found: true,
    jobSummary: {
      jobId: job.id,
      title: wrapUntrustedContent("job.title", job.title, 200),
      descriptionSummary: wrapUntrustedContent(
        "job.description",
        job.description,
        500
      ),
      category: job.category,
      type: job.type,
      budget: job.budget ?? null,
      hourlyMin: job.hourlyMin ?? null,
      hourlyMax: job.hourlyMax ?? null,
      experienceLevel: job.experienceLevel,
      proposalsCount: count,
      hasAlreadyApplied: Boolean(existingProposal),
    },
    matchingSkills,
    missingSkills,
    experienceAlignment,
    budgetRateAlignment,
    strengths,
    potentialConcerns,
    matchScore,
    scoreBreakdown: {
      skillScore,
      rateBudgetScore,
      experiencePortfolioScore,
      clientFreshnessScore,
      competitionScore,
    },
    practicalRecommendations,
    scoreNotice:
      "matchScore reflects profile-to-job alignment only and is not a hiring probability.",
  };
}

export async function getBidStrategyForMcp(
  freelancerId: string,
  jobId: string
) {
  const [job, freelancer, completedContracts, ownProposals] = await Promise.all([
    fetchOpenNonExpiredJob(jobId),
    prisma.user.findUnique({
      where: { id: freelancerId },
      select: {
        role: true,
        skills: true,
        hourlyRate: true,
        experience: true,
        portfolioProjects: true,
      },
    }),
    prisma.contract.findMany({
      where: { freelancerId, status: ContractStatus.COMPLETED },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { title: true },
    }),
    prisma.proposal.findMany({
      where: { freelancerId },
      select: {
        status: true,
        bidAmount: true,
        job: { select: { type: true } },
      },
    }),
  ]);

  if (!job || !freelancer || freelancer.role !== Role.FREELANCER) {
    return null;
  }

  const normalizedSkills = new Set(
    (freelancer.skills || []).map((s) => s.toLowerCase().trim()).filter(Boolean)
  );
  const skillsToEmphasize = (job.skills || []).filter((s) =>
    normalizedSkills.has(s.toLowerCase().trim())
  );

  const sameTypeAccepted = ownProposals.filter(
    (p) => p.status === ProposalStatus.ACCEPTED && p.job?.type === job.type
  );
  const ownAcceptedAverageBid =
    sameTypeAccepted.length > 0
      ? Math.round(
          (sameTypeAccepted.reduce((sum, p) => sum + p.bidAmount, 0) /
            sameTypeAccepted.length) *
            100
        ) / 100
      : null;

  const count = job.proposalsCount ?? 0;
  const competitionConsiderations =
    count < 5
      ? `Low observed proposal count (${count}). Submitting a clear, scoped proposal early is advantageous.`
      : count < 15
        ? `Moderate observed proposal count (${count}). Differentiate with specific relevant deliverables.`
        : `High observed proposal count (${count}). Focus tightly on exact skill fit and concise proof of prior work.`;

  const pricingConsiderations: {
    profileHourlyRate: number | null;
    postedJobBudget: number | null;
    postedHourlyRange: { min: number | null; max: number | null } | null;
    yourHistoricalAcceptedAvgForJobType: number | null;
    guidance: string;
  } = {
    profileHourlyRate: freelancer.hourlyRate ?? null,
    postedJobBudget: job.type === "FIXED" ? job.budget ?? null : null,
    postedHourlyRange:
      job.type === "HOURLY"
        ? { min: job.hourlyMin ?? null, max: job.hourlyMax ?? null }
        : null,
    yourHistoricalAcceptedAvgForJobType: ownAcceptedAverageBid,
    guidance:
      job.type === "HOURLY" && (job.hourlyMin || job.hourlyMax)
        ? `Anchor your quote within $${job.hourlyMin ?? "?"}–$${job.hourlyMax ?? "?"}/hr if it covers your $${freelancer.hourlyRate ?? "?"}/hr target.`
        : job.type === "FIXED" && job.budget
          ? `Break the $${job.budget} fixed budget into explicit milestones tied to clear deliverables.`
          : "No budget range was specified on this listing; propose a scoped milestone breakdown or hourly estimate.",
  };

  return {
    jobSummary: {
      jobId: job.id,
      title: wrapUntrustedContent("job.title", job.title, 200),
      type: job.type,
      experienceLevel: job.experienceLevel,
      proposalsCount: count,
    },
    suggestedBiddingApproach:
      skillsToEmphasize.length > 0
        ? "Lead with direct matching skills, reference similar completed work, and propose clear milestones."
        : "Position around adjacent technical strengths and ask clarifying scope questions before locking final pricing.",
    relevantExperienceToHighlight: [
      ...(freelancer.experience
        ? [sanitizeUntrustedText(freelancer.experience, 120)]
        : []),
      ...completedContracts.map((c) =>
        sanitizeUntrustedText(`Completed contract: ${c.title}`, 140)
      ),
      ...(freelancer.portfolioProjects || [])
        .slice(0, 3)
        .map((p) => sanitizeUntrustedText(`Portfolio: ${p.title}`, 140)),
    ],
    skillsToEmphasize,
    competitionConsiderations,
    pricingConsiderations,
    recommendedNextSteps: [
      "Review the full job description on WorkPulse before quoting.",
      "Verify milestone scope or weekly hour expectations.",
      "Submit your proposal directly through the WorkPulse job page.",
    ],
    dataLimitations:
      "Competitor bid amounts and external market rates are not available on WorkPulse and are never estimated.",
  };
}

export async function getProposalSuggestionsForMcp(
  freelancerId: string,
  params: {
    jobId: string;
    tone?: "concise" | "consultative" | "technical";
    additionalContext?: string;
  }
) {
  const [job, freelancer, completedContracts] = await Promise.all([
    fetchOpenNonExpiredJob(params.jobId),
    prisma.user.findUnique({
      where: { id: freelancerId },
      select: {
        role: true,
        name: true,
        title: true,
        skills: true,
        experience: true,
        portfolioProjects: true,
      },
    }),
    prisma.contract.findMany({
      where: { freelancerId, status: ContractStatus.COMPLETED },
      orderBy: { createdAt: "desc" },
      take: 3,
      select: { title: true },
    }),
  ]);

  if (!job || !freelancer || freelancer.role !== Role.FREELANCER) {
    return null;
  }

  const tone = params.tone || "consultative";
  const normalizedSkills = new Set(
    (freelancer.skills || []).map((s) => s.toLowerCase().trim()).filter(Boolean)
  );
  const matchingSkills = (job.skills || []).filter((s) =>
    normalizedSkills.has(s.toLowerCase().trim())
  );
  const safeContext = params.additionalContext
    ? sanitizeUntrustedText(params.additionalContext, 400)
    : null;

  const openingByTone = {
    concise: `I can help deliver this ${job.category} project using ${matchingSkills.slice(0, 3).join(", ") || "my core stack"}.`,
    consultative: `I reviewed your ${job.category} requirements and would love to help clarify key milestones and deliver a reliable solution.`,
    technical: `Your ${job.category} scope aligns directly with my background in ${matchingSkills.slice(0, 4).join(", ") || "production engineering"}.`,
  };

  return {
    jobTitle: wrapUntrustedContent("job.title", job.title, 200),
    tone,
    suggestedStructure: [
      "1. Direct opening referencing the job's core goal",
      "2. Relevant skills and past project proof",
      "3. Proposed phased execution / milestone plan",
      "4. 2–3 clarifying questions for the client",
      "5. Availability and next step",
    ],
    recommendedOpening: openingByTone[tone],
    relevantSkillsAndExperience: {
      matchingSkills,
      profileTitle: freelancer.title
        ? sanitizeUntrustedText(freelancer.title, 120)
        : null,
      completedContracts: completedContracts.map((c) =>
        sanitizeUntrustedText(c.title, 120)
      ),
      portfolioProjects: (freelancer.portfolioProjects || [])
        .slice(0, 3)
        .map((p) => sanitizeUntrustedText(p.title, 120)),
      ...(safeContext ? { userProvidedContext: safeContext } : {}),
    },
    suggestedProjectApproach:
      job.type === "FIXED"
        ? [
            "Milestone 1: Requirements confirmation, architecture setup, and initial prototype.",
            "Milestone 2: Core feature implementation and automated verification.",
            "Milestone 3: Final polish, QA, and handoff.",
          ]
        : [
            "Week 1: Audit requirements, set up environment, and deliver first working increment.",
            "Ongoing: Weekly progress checkpoints with clear deliverables and tracked hours.",
          ],
    questionsWorthAsking: [
      "What are the top priority deliverables for the first milestone?",
      "Are there existing repositories, designs, or API specs to integrate with?",
      "What is your target launch timeline?",
    ],
    suggestedClosing:
      "Happy to jump on a quick pre-hire chat on WorkPulse to align on scope and timeline.",
    readOnlyNotice:
      "Suggestions only. No proposal was saved, created, or submitted.",
  };
}
