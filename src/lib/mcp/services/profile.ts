import { ContractStatus, Role } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { sanitizeUntrustedText } from "@/lib/mcp/sanitize";

export interface McpFreelancerProfileDto {
  displayName: string | null;
  title: string | null;
  bio: string | null;
  location: string | null;
  skills: string[];
  hourlyRate: number | null;
  experience: string | null;
  languages: string[];
  isAvailable: boolean;
  completedContractsCount: number;
  averageRating: number | null;
  totalReviews: number;
  portfolioProjects?: Array<{
    title: string;
    description: string | null;
    projectUrl: string | null;
    skills: string[];
  }>;
  employmentHistory?: Array<{
    company: string;
    position: string;
    startDate: string;
    endDate: string | null;
    current: boolean;
  }>;
  educationHistory?: Array<{
    institution: string;
    degree: string | null;
    fieldOfStudy: string | null;
  }>;
  certifications?: Array<{
    name: string;
    issuer: string;
  }>;
}

export async function getFreelancerMcpProfile(
  freelancerId: string,
  options?: { includeHistory?: boolean }
): Promise<McpFreelancerProfileDto | null> {
  const user = await prisma.user.findUnique({
    where: { id: freelancerId },
    select: {
      role: true,
      name: true,
      title: true,
      bio: true,
      location: true,
      skills: true,
      hourlyRate: true,
      experience: true,
      languages: true,
      isAvailable: true,
      portfolioProjects: true,
      employmentHistory: true,
      educationHistory: true,
      certifications: true,
    },
  });

  if (!user || user.role !== Role.FREELANCER) {
    return null;
  }

  const [completedContractsCount, reviewsAgg] = await Promise.all([
    prisma.contract.count({
      where: { freelancerId, status: ContractStatus.COMPLETED },
    }),
    prisma.review.aggregate({
      where: { revieweeId: freelancerId },
      _avg: { rating: true },
      _count: { rating: true },
    }),
  ]);

  const totalReviews = reviewsAgg._count?.rating ?? 0;
  const averageRating =
    totalReviews > 0 && reviewsAgg._avg?.rating
      ? Math.round(reviewsAgg._avg.rating * 10) / 10
      : null;

  const base: McpFreelancerProfileDto = {
    displayName: user.name ? sanitizeUntrustedText(user.name, 100) : null,
    title: user.title ? sanitizeUntrustedText(user.title, 150) : null,
    bio: user.bio ? sanitizeUntrustedText(user.bio, 1200) : null,
    location: user.location ? sanitizeUntrustedText(user.location, 100) : null,
    skills: (user.skills || []).slice(0, 50),
    hourlyRate: user.hourlyRate ?? null,
    experience: user.experience ? sanitizeUntrustedText(user.experience, 100) : null,
    languages: (user.languages || []).slice(0, 20),
    isAvailable: user.isAvailable,
    completedContractsCount,
    averageRating,
    totalReviews,
  };

  if (options?.includeHistory) {
    base.portfolioProjects = (user.portfolioProjects || []).slice(0, 10).map((p) => ({
      title: sanitizeUntrustedText(p.title, 120),
      description: p.description ? sanitizeUntrustedText(p.description, 400) : null,
      projectUrl: p.projectUrl ?? null,
      skills: (p.skills || []).slice(0, 15),
    }));
    base.employmentHistory = (user.employmentHistory || []).slice(0, 10).map((e) => ({
      company: sanitizeUntrustedText(e.company, 120),
      position: sanitizeUntrustedText(e.position, 120),
      startDate: e.startDate,
      endDate: e.endDate ?? null,
      current: e.current,
    }));
    base.educationHistory = (user.educationHistory || []).slice(0, 10).map((ed) => ({
      institution: sanitizeUntrustedText(ed.institution, 120),
      degree: ed.degree ? sanitizeUntrustedText(ed.degree, 120) : null,
      fieldOfStudy: ed.fieldOfStudy ? sanitizeUntrustedText(ed.fieldOfStudy, 120) : null,
    }));
    base.certifications = (user.certifications || []).slice(0, 10).map((c) => ({
      name: sanitizeUntrustedText(c.name, 120),
      issuer: sanitizeUntrustedText(c.issuer, 120),
    }));
  }

  return base;
}
