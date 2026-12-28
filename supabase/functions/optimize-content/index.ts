import "https://deno.land/x/xhr@0.1.0/mod.ts";
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

interface QueryChunkAssignment {
  chunkIndex: number;
  queries: string[];
}

interface OptimizationRequest {
  type: 'analyze' | 'optimize' | 'optimize_focused' | 'explain' | 'suggest_keywords' | 'summarize' | 'generateContentBrief' | 'generate_gap_brief' | 'generate_fanout' | 'generate_fanout_tree' | 'deduplicate_fanout' | 'analyze_architecture';
  content: string;
  queries?: string[];
  query?: string;  // Single query for generateContentBrief
  gapQuery?: string;  // For generate_gap_brief
  currentScores?: Record<string, number>;
  analysis?: any;
  validatedChanges?: any;
  chunkScoreData?: any;
  queryAssignments?: QueryChunkAssignment[];
  chunks?: string[];
  primaryQuery?: string;
  contentContext?: string;
  maxDepth?: number;
  branchFactor?: number;
  similarityThreshold?: number;
  headings?: string[];
  existingHeadings?: string[];  // For generate_gap_brief
  chunkScores?: any;
  chunkSummaries?: { index: number; heading?: string; preview: string }[];
  // Deduplication options
  primaryEntities?: string[];
  threshold?: number;
}

// Dynamic token limits by operation type - prevents truncation while optimizing costs
const maxTokensByType: Record<OptimizationRequest['type'], number> = {
  'analyze': 8192,
  'optimize': 32768,
  'optimize_focused': 16384,
  'explain': 4096,
  'suggest_keywords': 2048,
  'summarize': 8192,
  'generateContentBrief': 4096,
  'generate_gap_brief': 4096,
  'generate_fanout': 4096,
  'generate_fanout_tree': 8192,
  'deduplicate_fanout': 2048,
  'analyze_architecture': 8192,
};

// Helper function for cosine similarity
function cosineSimilarity(a: number[], b: number[]): number {
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}

// Generate unique ID
function generateId(): string {
  return Math.random().toString(36).substr(2, 9);
}

// Passage Score context to educate AI about the scoring system
const PASSAGE_SCORE_CONTEXT = `
PASSAGE SCORE SYSTEM:
Passage Score (0-100) predicts RAG retrieval probability using cosine similarity 
between chunk and query embeddings from Google's Gemini embedding model.

FORMULA: Passage Score = cosine similarity × 100

QUALITY TIERS:
- Excellent (90-100): High retrieval probability, likely top 5 results
- Good (75-89): Strong candidate for top 10 results  
- Moderate (60-74): Competitive but depends on other content
- Weak (40-59): May be retrieved if competition is low
- Poor (0-39): Likely filtered out during retrieval

HOW GEMINI EMBEDDINGS WORK:
Gemini uses task-type differentiation (RETRIEVAL_QUERY vs RETRIEVAL_DOCUMENT) 
which naturally handles query-document asymmetry. Higher cosine similarity means 
better semantic alignment between what users search for and what the content provides.

OPTIMIZATION GOAL: Maximize semantic alignment with target queries.
`;

// Every caller must be a signed-in user. The publishable key alone is not enough:
// it is public, so without this check anyone could run these functions on our AI keys.
async function requireUser(req: Request): Promise<Response | null> {
  const unauthorized = () =>
    new Response(JSON.stringify({ success: false, error: 'Sign in required' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  const authHeader = req.headers.get('Authorization') ?? '';
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!authHeader.startsWith('Bearer ') || !supabaseUrl || !anonKey) return unauthorized();
  try {
    const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { Authorization: authHeader, apikey: anonKey },
    });
    if (!res.ok) {
      await res.text();
      return unauthorized();
    }
    const user = await res.json();
    // Anonymous sign-ins do not count as a signed-in user.
    return user?.id && !user.is_anonymous ? null : unauthorized();
  } catch {
    return unauthorized();
  }
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  const authError = await requireUser(req);
  if (authError) return authError;

  try {
    const OPENAI_API_KEY = Deno.env.get('OPENAI_API_KEY');
    if (!OPENAI_API_KEY) {
      console.error('OPENAI_API_KEY not configured');
      return new Response(
        JSON.stringify({ error: 'OpenAI API key not configured' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { type, content, queries, query, gapQuery, currentScores, analysis, validatedChanges, chunkScoreData, queryAssignments, chunks, primaryQuery, contentContext, maxDepth, branchFactor, similarityThreshold, headings, existingHeadings, chunkScores, chunkSummaries, primaryEntities, threshold }: OptimizationRequest = await req.json();

    console.log(`Processing ${type} request for content length: ${content?.length}, queries: ${queries?.length}`);

    let systemPrompt = '';
    let userPrompt = '';
    let tools: any[] = [];
    let toolChoice: any = undefined;

    if (type === 'analyze') {
      systemPrompt = `You are a content optimization expert for RAG retrieval systems.

${PASSAGE_SCORE_CONTEXT}

Analyze content to identify optimization opportunities that improve Passage Score:
1. Topic boundaries where splits would improve focus
2. Missing context that would improve semantic coverage
3. Pronouns/references that create cross-chunk dependencies
4. Heading opportunities that add semantic signals
5. Missing related concepts that queries might include

Prioritize changes that improve semantic alignment with target queries.`;

      userPrompt = `Analyze this content for Passage Score optimization:

Content:
"""
${content}
"""

Target Queries:
${queries?.map((q, i) => `${i + 1}. "${q}"`).join('\n') || 'None provided'}

${currentScores ? `Current Scores:\n${JSON.stringify(currentScores, null, 2)}` : ''}

Identify optimization opportunities and rank by expected impact.`;

      tools = [{
        type: "function",
        function: {
          name: "analyze_content",
          description: "Analyze content for retrieval optimization opportunities",
          parameters: {
            type: "object",
            properties: {
              topic_segments: {
                type: "array",
                description: "Identified topic boundaries",
                items: {
                  type: "object",
                  properties: {
                    start_pos: { type: "integer" },
                    end_pos: { type: "integer" },
                    topic: { type: "string" },
                    related_queries: { type: "array", items: { type: "string" } }
                  },
                  required: ["start_pos", "end_pos", "topic", "related_queries"]
                }
              },
              optimization_opportunities: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    type: { type: "string", enum: ["split_paragraph", "add_heading", "replace_pronoun", "add_context", "reorder_sentences"] },
                    position: { type: "integer" },
                    priority: { type: "string", enum: ["high", "medium", "low"] },
                    affected_queries: { type: "array", items: { type: "string" } },
                    expected_impact: { type: "string" },
                    reasoning: { type: "string" }
                  },
                  required: ["type", "position", "priority", "reasoning"]
                }
              }
            },
            required: ["topic_segments", "optimization_opportunities"]
          }
        }
      }];
      toolChoice = { type: "function", function: { name: "analyze_content" } };

    } else if (type === 'optimize') {
      systemPrompt = `You optimize content for RAG (Retrieval-Augmented Generation) retrieval.

${PASSAGE_SCORE_CONTEXT}

OPTIMIZATION APPROACH:
1. IMPROVE INFORMATION DENSITY
   - Add specific facts, numbers, examples relevant to the topic
   - Remove vague or generic filler statements
   - Make claims concrete and verifiable

2. ENSURE SELF-CONTAINMENT
   - Each section should make sense read in isolation
   - Define terms on first use within a section
   - Avoid "as mentioned above" or cross-references

3. MATCH SEARCH INTENT
   - What answer would someone searching this topic want?
   - Ensure that answer is clearly present
   - Include related concepts they'd expect

WHAT HURTS RETRIEVAL (avoid these):
- KEYWORD STUFFING - Repeating query phrases does NOT help; once naturally is enough
- FILLER CONTENT - Words like "importantly," "it's worth noting," "essentially" dilute focus
- VAGUE STATEMENTS - "There are many benefits" says nothing; be specific
- GOING OFF-TOPIC - Stay focused on the passage's core subject

CONSTRAINTS:
- Preserve all original facts and meaning
- Maintain natural, professional tone
- Do NOT add or modify headings (structure is handled separately)
- Do NOT stuff keywords - one natural mention is sufficient
- Keep content length similar to original (±20%)

Output the optimized content with specific before/after changes noted.`;

      userPrompt = `Original Content:
"""
${content}
"""

Analysis:
${JSON.stringify(analysis, null, 2)}

${currentScores ? `Current Passage Scores:\n${JSON.stringify(currentScores, null, 2)}` : ''}

Target Queries: ${queries?.join(', ') || 'None'}

Rewrite the content applying the identified optimizations. For each change:
1. Show exact before/after text
2. Explain impact on semantic similarity
3. Predict Passage Score improvement

Maintain readability - don't make it robotic.`;

      tools = [{
        type: "function",
        function: {
          name: "generate_optimizations",
          description: "Generate optimized content with tracked changes",
          parameters: {
            type: "object",
            properties: {
              optimized_chunks: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    chunk_number: { type: "integer" },
                    heading: { type: "string", description: "Suggested heading for this chunk" },
                    original_text: { type: "string" },
                    optimized_text: { type: "string" },
                    changes_applied: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          change_id: { type: "string" },
                          change_type: { type: "string", enum: ["split_paragraph", "add_heading", "replace_pronoun", "add_context", "reorder_sentences"] },
                          before: { type: "string" },
                          after: { type: "string" },
                          reason: { type: "string" },
                          expected_improvement: { type: "string" }
                        },
                        required: ["change_id", "change_type", "before", "after", "reason", "expected_improvement"]
                      }
                    }
                  },
                  required: ["chunk_number", "original_text", "optimized_text", "changes_applied"]
                }
              }
            },
            required: ["optimized_chunks"]
          }
        }
      }];
      toolChoice = { type: "function", function: { name: "generate_optimizations" } };

    } else if (type === 'optimize_focused') {
      // FOCUSED OPTIMIZATION: Each chunk is optimized ONLY for its assigned queries
      // This prevents keyword stuffing and creates natural, focused content
      
      if (!queryAssignments || !chunks || chunks.length === 0) {
        return new Response(
          JSON.stringify({ error: 'optimize_focused requires queryAssignments and chunks' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      systemPrompt = `You optimize content passages for RAG (Retrieval-Augmented Generation) retrieval systems.

GOAL: Improve the likelihood that this passage is retrieved when a user searches for the assigned query.

HOW RAG RETRIEVAL WORKS:
- Content is converted to embedding vectors capturing semantic meaning
- Query is converted to an embedding vector
- Cosine similarity measures how well meanings align
- Higher semantic alignment = higher retrieval probability

WHAT IMPROVES RETRIEVAL:
1. ANSWER THE QUERY - If the query is a question, ensure a clear answer exists
2. ADD SPECIFIC FACTS - Include concrete details: numbers, names, examples, timeframes
3. MAKE IT SELF-CONTAINED - The passage should make sense without external context
4. USE NATURAL DOMAIN VOCABULARY - Include terms experts would use, not forced keywords
5. COVER MULTIPLE FACETS - Address different aspects someone searching this query would want

WHAT HURTS RETRIEVAL:
1. KEYWORD STUFFING - Repeating the query phrase does NOT help; once is enough
2. FILLER CONTENT - Words like "importantly," "it's worth noting," "essentially" dilute focus
3. VAGUE STATEMENTS - "There are many benefits" says nothing; be specific
4. GOING OFF-TOPIC - Stay focused on the passage's core subject

CRITICAL CONSTRAINTS:
- Preserve all original facts, numbers, and claims
- Maintain professional, natural tone
- Do NOT add markdown headings (# ## etc.) - output body text only
- Do NOT repeat the query phrase more than once naturally
- Keep similar length to original (±20%)
- The section context is provided so you understand the topic; don't repeat it in output

OUTPUT FORMAT:
Return optimized body content only. No headings, no metadata, just the improved paragraph/prose content.`;

      // Build the focused prompt with chunk-query assignments
      // Separate cascade context from body content so AI knows not to include headings
      const chunkAssignmentDetails = queryAssignments.map((assignment) => {
        const chunkText = chunks[assignment.chunkIndex] || '';
        
        // Separate cascade context from body content
        // The chunk.text format is: "# H1\n\n## H2\n\nBody content..."
        const headingMatch = chunkText.match(/^((?:#{1,6}\s+[^\n]+\n+)+)/);
        const cascadeContext = headingMatch ? headingMatch[1].trim() : '';
        const bodyContent = headingMatch ? chunkText.slice(headingMatch[0].length).trim() : chunkText;

        return `
CHUNK ${assignment.chunkIndex + 1}:

SECTION CONTEXT (for your understanding, do NOT include in output):
${cascadeContext || '(No heading context)'}

BODY CONTENT TO OPTIMIZE:
"""
${bodyContent}
"""

ASSIGNED QUERIES (optimize ONLY for these): 
${assignment.queries.map((q: string, i: number) => `  ${i + 1}. "${q}"`).join('\n')}
`;
      }).join('\n---\n');

      userPrompt = `Optimize each chunk ONLY for its assigned queries.

${chunkAssignmentDetails}

For each chunk:
1. Rewrite to maximize Passage Score for ASSIGNED queries only
2. Do NOT add content targeting other queries
3. Track specific changes made
4. Keep content natural and focused`;

      tools = [{
        type: "function",
        function: {
          name: "generate_focused_optimizations",
          description: "Generate focused optimizations per chunk for assigned queries only",
          parameters: {
            type: "object",
            properties: {
              optimized_chunks: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    chunk_number: { type: "integer", description: "1-indexed chunk number" },
                    assigned_queries: { type: "array", items: { type: "string" }, description: "The queries this chunk was optimized for" },
                    heading: { type: "string", description: "Suggested heading for this chunk" },
                    original_text: { type: "string" },
                    optimized_text: { type: "string" },
                    changes_applied: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          change_id: { type: "string" },
                          change_type: { type: "string", enum: ["split_paragraph", "add_heading", "replace_pronoun", "add_context", "reorder_sentences", "add_keywords", "improve_clarity"] },
                          before: { type: "string" },
                          after: { type: "string" },
                          target_query: { type: "string", description: "Which assigned query this change targets" },
                          reason: { type: "string" },
                          expected_improvement: { type: "string" }
                        },
                        required: ["change_id", "change_type", "before", "after", "target_query", "reason", "expected_improvement"]
                      }
                    }
                  },
                  required: ["chunk_number", "assigned_queries", "original_text", "optimized_text", "changes_applied"]
                }
              }
            },
            required: ["optimized_chunks"]
          }
        }
      }];
      toolChoice = { type: "function", function: { name: "generate_focused_optimizations" } };

    } else if (type === 'explain') {
      systemPrompt = `You explain content optimization changes in terms of Passage Score impact.

${PASSAGE_SCORE_CONTEXT}

For each change:
1. What specifically changed (concrete before/after)
2. How it affects semantic similarity (meaning alignment)
3. Net Passage Score impact with actual numbers

Keep explanations to 2-3 sentences. Use Passage Score tier names (Excellent, Good, Moderate, Weak, Poor) when relevant.`;

      userPrompt = `Generate user-facing explanations for these validated changes:

${JSON.stringify(validatedChanges, null, 2)}

Queries: ${queries?.join(', ') || 'None'}

Explain each change in terms of Passage Score improvement. Make explanations clear for content creators who may not know RAG internals.`;

      tools = [{
        type: "function",
        function: {
          name: "generate_explanations",
          description: "Generate user-friendly explanations for changes",
          parameters: {
            type: "object",
            properties: {
              explanations: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    change_id: { type: "string" },
                    title: { type: "string" },
                    explanation: { type: "string" },
                    impact_summary: { type: "string" },
                    trade_offs: { type: "string" }
                  },
                  required: ["change_id", "title", "explanation", "impact_summary"]
                }
              }
            },
            required: ["explanations"]
          }
        }
      }];
      toolChoice = { type: "function", function: { name: "generate_explanations" } };

    } else if (type === 'suggest_keywords') {
      systemPrompt = `You are an SEO and content retrieval expert. Analyze content to identify the most valuable target SEO keywords that users would likely search for to find this content.

CRITICAL REQUIREMENT: Each keyword MUST be exactly 2-5 words long. No single-word keywords. No phrases longer than 5 words.

Focus on:
1. Primary topics and entities mentioned
2. User intent - what questions would lead someone to this content
3. Long-tail keywords with good specificity (2-5 words)
4. Keywords that would have high retrieval relevance
5. Mix of head terms and specific multi-word phrases

Prioritize keywords by search intent alignment and retrieval potential.`;

      userPrompt = `Analyze this content and suggest 5-7 target SEO keywords that would be most valuable for retrieval optimization:

Content:
"""
${content}
"""

Suggest keywords that:
- Are exactly 2-5 words long (REQUIRED - no single words, no phrases over 5 words)
- Represent the main topics users would search for
- Have high semantic alignment with the content
- Would be useful for embedding-based retrieval testing`;

      tools = [{
        type: "function",
        function: {
          name: "suggest_keywords",
          description: "Suggest SEO keywords for the content",
          parameters: {
            type: "object",
            properties: {
              keywords: {
                type: "array",
                description: "Suggested SEO keywords ranked by relevance",
                items: {
                  type: "object",
                  properties: {
                    keyword: { type: "string", description: "The suggested keyword or phrase" },
                    reason: { type: "string", description: "Why this keyword is valuable for retrieval" },
                    intent: { type: "string", enum: ["informational", "navigational", "transactional", "commercial"], description: "Search intent type" }
                  },
                  required: ["keyword", "reason", "intent"]
                }
              }
            },
            required: ["keywords"]
          }
        }
      }];
      toolChoice = { type: "function", function: { name: "suggest_keywords" } };

    } else if (type === 'generate_fanout') {
      // Aspect-based query decomposition for comprehensive coverage
      const fanoutQuery = primaryQuery || content;
      
      const fanoutSystemPrompt = `You decompose search queries into their underlying aspects and facets.

When someone searches a question, they're often looking for MULTIPLE TYPES of information that together form a complete answer. Your job is to identify these aspects.

PRIMARY QUERY: "${fanoutQuery}"

TASK: Generate 5-6 sub-queries that each explore a DIFFERENT ASPECT of the primary query.

RULES FOR ASPECT DECOMPOSITION:

1. Each sub-query must answer PART OF the primary question
   - If primary asks "why X is bad" → each sub-query explores a DIFFERENT REASON
   - If primary asks "how to do X" → each sub-query explores a DIFFERENT STEP or METHOD
   - If primary asks "what is X" → each sub-query explores a DIFFERENT DIMENSION (definition, history, examples, uses)

2. Sub-queries should be RETRIEVAL-FOCUSED
   - They should match passages that CONTAIN the answer
   - NOT questions about what to do with the answer
   - NOT tangential topics

3. Together, sub-queries should provide COMPLETE COVERAGE
   - A document that answers ALL sub-queries would fully answer the primary query
   - Missing any sub-query = incomplete answer

EXAMPLES:

PRIMARY: "why is live nation hated"
GOOD ASPECTS (each explores a different REASON for hatred):
- "What fee practices make people hate Live Nation?" (aspect: fees)
- "How does Live Nation's monopoly affect ticket availability?" (aspect: market power)
- "What customer service problems does Live Nation have?" (aspect: service)
- "How does Live Nation treat artists and venues unfairly?" (aspect: business practices)
- "What safety incidents have occurred at Live Nation events?" (aspect: safety)

BAD (these are different questions, not aspects):
- "What can consumers do about Live Nation?" (action, not reason)
- "Live Nation vs Ticketmaster comparison" (they're the same company)
- "How to buy tickets without Live Nation" (avoidance, not reason)
- "Should I boycott Live Nation?" (decision, not reason)

PRIMARY: "how to choose an RPO provider"
GOOD ASPECTS (each explores a different EVALUATION DIMENSION):
- "What experience and track record should an RPO provider have?" (aspect: credentials)
- "How should RPO pricing and contract terms be structured?" (aspect: pricing)
- "What technology capabilities should an RPO provider offer?" (aspect: tech stack)
- "How to evaluate RPO provider culture fit and communication?" (aspect: soft factors)
- "What SLAs and guarantees should an RPO contract include?" (aspect: accountability)

BAD (these are tangential):
- "What is RPO?" (definition, not selection criteria)
- "RPO vs staffing agency" (comparison, not how to choose)
- "RPO implementation timeline" (post-selection, not selection)

PRIMARY: "benefits of remote work"
GOOD ASPECTS (each explores a different BENEFIT CATEGORY):
- "How does remote work improve employee productivity?" (aspect: productivity)
- "What cost savings do companies see from remote work?" (aspect: financial)
- "How does remote work affect employee mental health and satisfaction?" (aspect: wellbeing)
- "What talent acquisition advantages does remote work provide?" (aspect: hiring)
- "How does remote work impact work-life balance?" (aspect: lifestyle)

OUTPUT FORMAT:
Return a JSON object with queries array. Each should be a complete question (8-20 words) that explores ONE distinct aspect of the primary query.

{
  "queries": [
    {"query": "...", "aspect": "brief label for what aspect this covers"}
  ]
}`;

      const fanoutUserPrompt = `Primary Query: "${fanoutQuery}"

${contentContext ? `Content Context:\n${contentContext.slice(0, 500)}\n\n` : ''}Generate 5-6 aspect-based sub-queries that each explore a DIFFERENT facet of answering the primary query. Each must be a FULL SENTENCE (8-20 words). Return as JSON.`;

      const OPENAI_API_KEY = Deno.env.get('OPENAI_API_KEY');
      
      const fanoutResponse = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${OPENAI_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-5.2',
          messages: [
            { role: 'system', content: fanoutSystemPrompt },
            { role: 'user', content: fanoutUserPrompt }
          ],
          response_format: { type: 'json_object' },
          temperature: 0.7,
        }),
      });

      if (!fanoutResponse.ok) {
        const errorText = await fanoutResponse.text();
        console.error('OpenAI fan-out error:', errorText);
        throw new Error('Failed to generate fan-out queries');
      }

      const fanoutData = await fanoutResponse.json();
      const fanoutResult = JSON.parse(fanoutData.choices[0]?.message?.content || '{"queries":[]}');
      
      console.log(`generate_fanout: ${(fanoutResult.queries || []).length} aspect queries generated`);
      
      return new Response(JSON.stringify({
        suggestions: (fanoutResult.queries || []).map((q: any) => ({
          query: q.query,
          intent: 'aspect',
          aspect: q.aspect,
        })),
      }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    
  } else if (type === 'generate_fanout_tree') {
      // TRUE RECURSIVE fanout tree generation
      const pq = primaryQuery;
      const ctx = contentContext;
      const targetDepth = maxDepth ?? 3;
      const branch = branchFactor ?? 3;
      
      if (!pq) {
        return new Response(
          JSON.stringify({ error: 'generate_fanout_tree requires primaryQuery' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      
      console.log(`Generating recursive fanout tree for "${pq}" with depth=${targetDepth}, branch=${branch}`);
      
      // Root node
      const root: any = {
        id: generateId(),
        query: pq,
        intentType: 'primary',
        level: 0,
        parentId: null,
        children: [],
        isSelected: true,
      };
      
      // Intent types to rotate through at different levels
      const intentTypes = ['follow_up', 'specification', 'comparison', 'process', 'decision', 'problem'];
      
      // Word count validation
      function countWords(query: string): number {
        return query.trim().split(/\s+/).length;
      }
      
      function validateQueryLength(query: string, level: number): { valid: boolean; issue: string | null } {
        const wordCount = countWords(query);
        
        const limits: Record<number, { min: number; max: number }> = {
          1: { min: 6, max: 12 },
          2: { min: 8, max: 15 },
          3: { min: 10, max: 18 },
        };
        
        const limit = limits[Math.min(level, 3)];
        
        if (wordCount < limit.min) {
          return { valid: false, issue: `Too short: ${wordCount} words (min ${limit.min})` };
        }
        if (wordCount > limit.max) {
          return { valid: false, issue: `Too long: ${wordCount} words (max ${limit.max})` };
        }
        
        return { valid: true, issue: null };
      }
      
      // Check that L2 queries explore different dimensions, not variations of the same thing
      function checkQueryDiversity(queries: string[]): { diverse: boolean; warning: string | null } {
        const wordSets = queries.map(q => new Set(q.toLowerCase().split(/\s+/).filter(w => w.length > 3)));
        
        for (let i = 0; i < wordSets.length; i++) {
          for (let j = i + 1; j < wordSets.length; j++) {
            const intersection = [...wordSets[i]].filter(w => wordSets[j].has(w));
            const similarity = intersection.length / Math.min(wordSets[i].size, wordSets[j].size);
            
            if (similarity > 0.6) {
              return { 
                diverse: false, 
                warning: `Queries ${i+1} and ${j+1} are too similar (${Math.round(similarity*100)}% overlap)` 
              };
            }
          }
        }
        
        return { diverse: true, warning: null };
      }
      
      // Temperature by level
      function getTemperatureForLevel(level: number): number {
        if (level === 1) return 0.6;  // Controlled for L1
        if (level === 2) return 0.7;  // More variety for dimensions
        return 0.8; // Most variety for deep specifics
      }

      // Recursive child generation function
      async function buildChildren(parentNode: any, currentDepth: number): Promise<void> {
        if (currentDepth >= targetDepth) return;
        
        const isFirstLevel = currentDepth === 0;
        const isSecondLevel = currentDepth === 1;
        const numToGenerate = isFirstLevel ? 6 : branch;
        const actualLevel = currentDepth + 1;
        
        // Level 1: Sub-queries that DIRECTLY ANSWER the primary query
        const level1SystemPrompt = `You help answer questions by breaking them into retrievable sub-questions.

PRIMARY QUERY: "${pq}"

YOUR JOB: Generate 5-6 sub-queries that DIRECTLY HELP ANSWER the primary query.

CRITICAL RULE: Every sub-query must be something that, if answered, provides PART OF THE ANSWER to the primary query.

EXAMPLE 1:
Primary: "why is live nation hated?"
GOOD sub-queries (each answers PART of "why"):
- "What fee practices make people hate Live Nation?" (REASON: fees)
- "What monopoly concerns drive hatred of Live Nation?" (REASON: antitrust)
- "What customer service failures fuel Live Nation backlash?" (REASON: service)
- "What high-profile incidents caused public outrage at Live Nation?" (REASON: incidents)
- "How does Live Nation's market dominance hurt fans and artists?" (REASON: impact)

BAD sub-queries (don't answer "why"):
- "What can consumers do to avoid Live Nation?" ❌ Different question
- "How does Live Nation compare to StubHub?" ❌ Doesn't explain hatred
- "What is Live Nation's business model?" ❌ Too broad, doesn't explain hatred

EXAMPLE 2:
Primary: "how to choose an RPO provider"
GOOD sub-queries (each helps with "how to choose"):
- "What criteria matter most when evaluating RPO providers?" (HOW: criteria)
- "What questions should you ask RPO vendors during selection?" (HOW: questions)
- "What red flags indicate a bad RPO provider?" (HOW: warnings)
- "How do you compare RPO pricing models?" (HOW: pricing)
- "What does the RPO selection process look like?" (HOW: process)

BAD sub-queries:
- "What is RPO?" ❌ Doesn't help choose
- "Why do companies use RPO?" ❌ Different question
- "What happens after you choose an RPO?" ❌ Different question

THE TEST: Ask yourself "If I answer this sub-query, does it give me part of the answer to the primary query?"
- YES → Include it
- NO → Don't include it

Generate 5-6 sub-queries. Each should explore a DIFFERENT ASPECT of answering the primary query.
Keep queries 6-12 words each.

Return JSON:
{
  "queries": [
    { "query": "...", "aspectAnswered": "brief description of what aspect this answers" }
  ]
}`;

        // Level 2+: Drill deeper into the parent's aspect with specificity
        const level2PlusSystemPrompt = `You drill deeper into one aspect of a question.

ROOT QUESTION: "${pq}"
PARENT SUB-QUERY: "${parentNode.query}"
ASPECT BEING EXPLORED: "${(parentNode as any).aspectAnswered || 'unknown'}"

YOUR JOB: Generate ${numToGenerate} more specific questions that explore this aspect in greater detail.

HOW TO DRILL DEEPER:
1. Add SPECIFICITY (specific examples, named entities, time periods)
2. Explore SUB-DIMENSIONS of this aspect
3. Ask about EVIDENCE or EXAMPLES

EXAMPLE:
Root: "why is live nation hated?"
Parent (L1): "What fee practices make people hate Live Nation?"
Good L2 children:
- "What are the specific fees Ticketmaster charges and how much do they add to ticket prices?" (aspect: fee breakdown)
- "Why do Live Nation's 'service fees' and 'facility charges' anger consumers?" (aspect: fee types)
- "How did Taylor Swift's Eras Tour expose Live Nation's fee problems?" (aspect: incidents)
- "What percentage of a concert ticket goes to fees versus the artist?" (aspect: fee ratio)

EXAMPLE:
Root: "how to choose an RPO provider"
Parent (L1): "What criteria matter most when evaluating RPO providers?"
Good L2 children:
- "How do you evaluate an RPO provider's industry expertise and track record?" (aspect: expertise)
- "What technology and ATS integration capabilities should RPO providers have?" (aspect: technology)
- "How do you assess an RPO provider's service level guarantees?" (aspect: SLAs)
- "What questions reveal an RPO provider's true pricing and hidden fees?" (aspect: pricing)

THE TEST: Does this help answer the parent query with more specific detail?

Keep queries 8-18 words each.

Return JSON:
{
  "queries": [
    { "query": "...", "aspectAnswered": "what specific detail this adds" }
  ]
}`;

        // Select appropriate prompt based on level
        let systemPrompt: string;
        if (isFirstLevel) {
          systemPrompt = level1SystemPrompt;
        } else {
          // L2+ all use the unified level2Plus prompt
          systemPrompt = level2PlusSystemPrompt;
        }
        
        const level1UserPrompt = `Primary Query: "${pq}"

Content Context: ${ctx?.slice(0, 500) || 'Not provided'}

Generate 5-6 sub-queries that DIRECTLY HELP ANSWER the primary query.

Each sub-query should address a DIFFERENT ASPECT of the answer. Ask yourself: "If I answer this sub-query, does it provide part of the answer to the primary query?"

Respond with JSON.`;

        const level2PlusUserPrompt = `Primary Query: "${pq}"
Parent query: "${parentNode.query}"
Parent aspect: ${(parentNode as any).aspectAnswered || parentNode.intentType || 'general'}

Generate ${numToGenerate} sub-queries that drill DEEPER into the parent's aspect.

Add specificity: concrete examples, named entities, specific mechanisms, evidence.

Respond with JSON.`;

        let userPrompt: string;
        if (isFirstLevel) {
          userPrompt = level1UserPrompt;
        } else {
          userPrompt = level2PlusUserPrompt;
        }

        try {
          const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${OPENAI_API_KEY}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: 'gpt-5.2',
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
              ],
              response_format: { type: 'json_object' },
              temperature: getTemperatureForLevel(actualLevel),
            }),
          });
          
          if (!response.ok) {
            const errorText = await response.text();
            console.error(`Level ${actualLevel} fanout error:`, errorText);
            return;
          }
          
          const data = await response.json();
          const result = JSON.parse(data.choices[0]?.message?.content || '{"queries":[]}');
          const queries = result.queries || [];
          
          // Log with word counts and validation
          console.log(`Generated ${queries.length} queries at L${actualLevel} for "${parentNode.query.slice(0, 40)}..."`);
          queries.forEach((q: any) => {
            const qText = q.query || q;
            const validation = validateQueryLength(qText, actualLevel);
            const wordCount = countWords(qText);
            console.log(`  L${actualLevel}: "${qText}" (${wordCount} words${validation.issue ? `, ${validation.issue}` : ''})`);
          });
          
          // Check diversity for L2
          if (isSecondLevel && queries.length > 1) {
            const queryTexts = queries.map((q: any) => q.query || q);
            const diversity = checkQueryDiversity(queryTexts);
            if (!diversity.diverse) {
              console.warn(`  ⚠️ L2 diversity warning: ${diversity.warning}`);
            }
          }
          
          // Build child nodes
          const childPromises: Promise<void>[] = [];
          
          for (const q of queries.slice(0, numToGenerate)) {
            const childNode: any = {
              id: generateId(),
              query: q.query || q,
              aspectLabel: q.aspectAnswered || q.aspect || null,  // Capture the aspect label
              intentType: 'aspect',  // All fanout children are aspects now
              level: currentDepth + 1,
              parentId: parentNode.id,
              children: [],
              isSelected: true,
            };
            
            parentNode.children.push(childNode);
            
            // Recursively build children for this node
            if (currentDepth + 1 < targetDepth) {
              childPromises.push(buildChildren(childNode, currentDepth + 1));
            }
          }
          
          // Process children in parallel for speed, but limit concurrency
          if (childPromises.length > 0) {
            // Process in batches of 3 to avoid rate limits
            for (let i = 0; i < childPromises.length; i += 3) {
              await Promise.all(childPromises.slice(i, i + 3));
            }
          }
          
        } catch (err) {
          console.warn(`Level ${actualLevel} generation failed for "${parentNode.query}":`, err);
        }
      }
      
      // Start recursive generation from root
      await buildChildren(root, 0);
      
      // Count nodes
      const countNodes = (node: any): number => {
        return 1 + node.children.reduce((sum: number, child: any) => sum + countNodes(child), 0);
      };
      
      const tree = {
        root,
        totalNodes: countNodes(root),
        selectedNodes: countNodes(root),
        maxDepth: targetDepth,
      };
      
      console.log(`Recursive fanout tree generated with ${tree.totalNodes} total nodes across ${targetDepth} levels`);
      
      return new Response(JSON.stringify({ tree }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    
  } else if (type === 'deduplicate_fanout') {
    // Semantic deduplication of queries with entity-aware preference
    const queryList = queries || [];
    const dedupeThreshold = threshold ?? 0.85;
    const entities = primaryEntities || [];
      
      if (!queryList || queryList.length === 0) {
        return new Response(
          JSON.stringify({ uniqueIndices: [], removedCount: 0, duplicatePairs: [] }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    
    console.log(`Deduplicating ${queryList.length} queries with threshold ${dedupeThreshold}, ${entities.length} primary entities`);
    
    // Entity preservation scoring function
    function calculateEntityPreservation(query: string, primaryEntities: string[]): number {
      if (primaryEntities.length === 0) return 1;
      const queryLower = query.toLowerCase();
      const matchedCount = primaryEntities.filter(entity => 
        queryLower.includes(entity.toLowerCase())
      ).length;
      return matchedCount / primaryEntities.length;
    }
      
      // Generate embeddings for all queries
      const embeddingResponse = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${OPENAI_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'text-embedding-3-large',
          input: queryList,
        }),
      });
      
      if (!embeddingResponse.ok) {
        const errorText = await embeddingResponse.text();
        console.error('Embedding error:', errorText);
        throw new Error('Failed to generate embeddings for deduplication');
      }
      
      const embeddingData = await embeddingResponse.json();
      const embeddings = embeddingData.data.map((d: any) => d.embedding);
      
      // Compute pairwise similarity and find duplicates
      const duplicatePairs: Array<{i: number, j: number, similarity: number, keptIndex?: number, reason?: string}> = [];
      
      for (let i = 0; i < queryList.length; i++) {
        for (let j = i + 1; j < queryList.length; j++) {
          const similarity = cosineSimilarity(embeddings[i], embeddings[j]);
          if (similarity > dedupeThreshold) {
            duplicatePairs.push({ i, j, similarity });
          }
        }
      }
      
      // Entity-aware duplicate resolution
      const toRemove = new Set<number>();
      const pairsWithResolution: Array<{i: number, j: number, similarity: number, keptIndex: number, reason: string}> = [];
      
      for (const pair of duplicatePairs) {
        // Skip if one is already removed
        if (toRemove.has(pair.i) || toRemove.has(pair.j)) {
          continue;
        }
        
        const entityScore_i = calculateEntityPreservation(queryList[pair.i], entities);
        const entityScore_j = calculateEntityPreservation(queryList[pair.j], entities);
        
        let keptIndex: number;
        let reason: string;
        
        if (entityScore_j > entityScore_i + 0.1) {
          // j preserves significantly more entities, keep j
          toRemove.add(pair.i);
          keptIndex = pair.j;
          reason = `Higher entity preservation (${Math.round(entityScore_j * 100)}% vs ${Math.round(entityScore_i * 100)}%)`;
        } else if (entityScore_i > entityScore_j + 0.1) {
          // i preserves significantly more entities, keep i
          toRemove.add(pair.j);
          keptIndex = pair.i;
          reason = `Higher entity preservation (${Math.round(entityScore_i * 100)}% vs ${Math.round(entityScore_j * 100)}%)`;
        } else {
          // Similar entity preservation, prefer shorter query (less specific = less drift)
          const words_i = queryList[pair.i].split(/\s+/).length;
          const words_j = queryList[pair.j].split(/\s+/).length;
          
          if (words_j < words_i - 1) {
            toRemove.add(pair.i);
            keptIndex = pair.j;
            reason = `Shorter query (${words_j} vs ${words_i} words) with similar entity preservation`;
          } else {
            toRemove.add(pair.j);
            keptIndex = pair.i;
            reason = `Lower index with similar entity preservation (${Math.round(entityScore_i * 100)}%)`;
          }
        }
        
        pairsWithResolution.push({
          ...pair,
          keptIndex,
          reason
        });
      }
      
      const uniqueIndices = queryList.map((_: any, i: number) => i).filter((i: number) => !toRemove.has(i));
      
      console.log(`Deduplication complete: ${toRemove.size} duplicates removed, ${uniqueIndices.length} unique queries`);
      if (entities.length > 0) {
        console.log(`Entity-aware resolution used primary entities: ${entities.join(', ')}`);
      }
      
      return new Response(JSON.stringify({ 
        uniqueIndices,
        removedCount: toRemove.size,
        duplicatePairs: pairsWithResolution,
        entityAware: entities.length > 0,
      }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    
    } else if (type === 'summarize') {
      systemPrompt = `You are a RAG retrieval optimization expert. Analyze Passage Score changes and provide insights.

${PASSAGE_SCORE_CONTEXT}

For the optimization results:
1. RAG Impact Explanations: For each score change, explain why the Passage Score changed. Reference both cosine (semantic match) and chamfer (multi-aspect coverage) components.

2. Tier Movement: Note when chunks move between tiers (e.g., "Moderate → Good")

3. Further Optimization Suggestions: Suggest 2-4 actions that could further improve Passage Score. Be honest if improvements are unlikely.

4. Trade-Off Considerations: List 2-4 concerns about brand voice, UX, readability, SEO.

Use the actual Passage Score numbers provided, not just cosine.`;

      userPrompt = `Analyze these Passage Score changes from content optimization:

Score Data by Chunk (includes Passage Score, cosine, and chamfer):
${JSON.stringify(chunkScoreData, null, 2)}

Queries: ${queries?.join(', ') || 'None'}

Changes Applied:
${JSON.stringify(validatedChanges?.map((c: any) => ({ 
  chunk: c.chunk_number, 
  heading: c.heading,
  changes: c.changes_applied?.map((ch: any) => ch.change_type + ': ' + ch.reason)
})), null, 2)}

For each Passage Score change, explain the impact on RAG retrieval. Note tier transitions (e.g., Weak→Moderate). Then provide further suggestions and trade-off considerations.`;

      tools = [{
        type: "function",
        function: {
          name: "generate_summary",
          description: "Generate optimization summary with RAG explanations",
          parameters: {
            type: "object",
            properties: {
              rag_explanations: {
                type: "array",
                description: "RAG impact explanation for each chunk-query pair",
                items: {
                  type: "object",
                  properties: {
                    chunk_number: { type: "integer" },
                    query: { type: "string" },
                    explanation: { type: "string", description: "1-2 sentence explanation of why this score change matters for RAG retrieval" }
                  },
                  required: ["chunk_number", "query", "explanation"]
                }
              },
              further_suggestions: {
                type: "array",
                description: "Additional optimization suggestions",
                items: {
                  type: "object",
                  properties: {
                    suggestion: { type: "string" },
                    expected_impact: { type: "string", enum: ["high", "medium", "low", "unlikely"] },
                    reasoning: { type: "string" }
                  },
                  required: ["suggestion", "expected_impact", "reasoning"]
                }
              },
              trade_off_considerations: {
                type: "array",
                description: "Concerns to consider before applying changes",
                items: {
                  type: "object",
                  properties: {
                    category: { type: "string", enum: ["brand", "ux", "readability", "seo", "other"] },
                    concern: { type: "string" },
                    severity: { type: "string", enum: ["minor", "moderate", "significant"] }
                  },
                  required: ["category", "concern", "severity"]
                }
              }
            },
            required: ["rag_explanations", "further_suggestions", "trade_off_considerations"]
          }
        }
      }];
      toolChoice = { type: "function", function: { name: "generate_summary" } };
    
    } else if (type === 'generateContentBrief') {
      // Generate content brief for unassigned queries
      // query and chunkSummaries are already destructured from the initial req.json() at line 107
      if (!query || !chunkSummaries) {
        return new Response(
          JSON.stringify({ error: 'generateContentBrief requires query and chunkSummaries' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      systemPrompt = `You are a content strategist analyzing a document for content gaps.
A user wants to rank for the query "${query}" but no existing section adequately covers this topic.

Current document structure:
${chunkSummaries.map((c: any) => `[Chunk ${c.index}] ${c.heading || 'No heading'}: "${c.preview}"`).join('\n')}

Generate a content brief for a NEW section that would rank highly for this query.`;

      userPrompt = `Generate a content brief for query: "${query}"`;

      tools = [{
        type: "function",
        function: {
          name: "generate_content_brief",
          description: "Generate a content brief for a new section targeting the query",
          parameters: {
            type: "object",
            properties: {
              suggestedHeading: { type: "string", description: "Heading text matching document style" },
              headingLevel: { type: "string", enum: ["h2", "h3", "h4"] },
              placementDescription: { type: "string", description: "Where to place the new section" },
              placementAfterChunkIndex: { type: ["integer", "null"], description: "Chunk index after which to place, or null" },
              keyPoints: { 
                type: "array", 
                items: { type: "string" },
                description: "4-6 key points to cover"
              },
              targetWordCount: { 
                type: "object",
                properties: {
                  min: { type: "integer" },
                  max: { type: "integer" }
                },
                required: ["min", "max"]
              },
              draftOpening: { type: "string", description: "2-3 sentence opening paragraph" },
              gapAnalysis: { type: "string", description: "Why current content fails this query" }
            },
            required: ["suggestedHeading", "headingLevel", "placementDescription", "placementAfterChunkIndex", "keyPoints", "targetWordCount", "draftOpening", "gapAnalysis"]
          }
        }
      }];
      toolChoice = { type: "function", function: { name: "generate_content_brief" } };
    
    } else if (type === 'generate_gap_brief') {
      // Generate enhanced content brief for categorized content gaps (Category B)
      if (!gapQuery || !primaryQuery) {
        return new Response(
          JSON.stringify({ error: 'generate_gap_brief requires gapQuery and primaryQuery' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      const safeExistingHeadings = existingHeadings || [];
      const safePrimaryEntities = primaryEntities || [];
      const safeContentContext = contentContext || content || '';

      systemPrompt = `You are a content strategist creating detailed content briefs for SEO optimization.

CONTEXT:
- Primary query: "${primaryQuery}"
- Content gap query: "${gapQuery}"
- Existing content sections: ${safeExistingHeadings.length > 0 ? safeExistingHeadings.join(', ') : 'No existing headings provided'}
- Core entities that must be mentioned: ${safePrimaryEntities.length > 0 ? safePrimaryEntities.join(', ') : 'No primary entities specified'}

TASK: Create a comprehensive content brief for a NEW SECTION that addresses the gap query.

The brief must include:
1. RECOMMENDED HEADING (H2 level) - Clear, SEO-friendly heading
2. ESTIMATED LENGTH (word count range)
3. SUGGESTED PLACEMENT (which existing section to place after)
4. KEY POINTS TO COVER (5-8 bullet points)
5. REQUIRED ENTITIES (terms that must appear for SEO)
6. SEMANTIC ENRICHMENT (related concepts to include for depth)
7. EXAMPLE SENTENCES (2-3 model sentences showing tone/style)
8. INTERNAL LINKING OPPORTUNITIES (which existing sections to link to)
9. QUERY ALIGNMENT (how this section will answer the gap query)`;

      userPrompt = `Generate a content brief for the gap query: "${gapQuery}"

Content context:
${safeContentContext.slice(0, 2000)}

Existing sections: ${safeExistingHeadings.length > 0 ? safeExistingHeadings.join(', ') : 'None provided'}

Create a detailed brief that will help a content writer create a section that ranks highly for this gap query.`;

      tools = [{
        type: "function",
        function: {
          name: "generate_gap_brief",
          description: "Generate a comprehensive content brief for a content gap",
          parameters: {
            type: "object",
            properties: {
              heading: { type: "string", description: "Recommended H2 heading for the new section" },
              estimatedWords: { type: "string", description: "Word count range, e.g. '400-600'" },
              placement: { type: "string", description: "Where to place the new section, e.g. 'After [section name]'" },
              keyPoints: { 
                type: "array", 
                items: { type: "string" },
                description: "5-8 key points the section should cover"
              },
              requiredEntities: { 
                type: "array", 
                items: { type: "string" },
                description: "Terms/entities that must appear for SEO"
              },
              semanticEnrichment: { 
                type: "array", 
                items: { type: "string" },
                description: "Related concepts to include for topical depth"
              },
              exampleSentences: { 
                type: "array", 
                items: { type: "string" },
                description: "2-3 example sentences showing tone and style"
              },
              internalLinks: { 
                type: "array", 
                items: { type: "string" },
                description: "Sections to link to/from"
              },
              queryAlignment: { type: "string", description: "How this section answers the gap query" },
              gapAnalysis: { type: "string", description: "Why the current content fails to cover this query" }
            },
            required: ["heading", "estimatedWords", "placement", "keyPoints", "requiredEntities", "semanticEnrichment", "exampleSentences", "internalLinks", "queryAlignment", "gapAnalysis"]
          }
        }
      }];
      toolChoice = { type: "function", function: { name: "generate_gap_brief" } };

    } else if (type === 'analyze_architecture') {
      // Analyze document architecture for structural issues
      if (!chunks || chunks.length === 0) {
        return new Response(
          JSON.stringify({ error: 'analyze_architecture requires chunks' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      // Build chunk summaries for the AI
      const chunkSummaries = chunks.map((chunk: string, i: number) => {
        const scores = chunkScores?.[i]?.scores || {};
        const topQueries = Object.entries(scores)
          .sort(([,a], [,b]) => (b as number) - (a as number))
          .slice(0, 3)
          .map(([q, s]) => `${q} (${((s as number) * 100).toFixed(0)}%)`);
        
        return {
          index: i,
          heading: headings?.[i] || '(no heading)',
          preview: chunk.slice(0, 400).replace(/\n+/g, ' '),
          wordCount: chunk.split(/\s+/).length,
          topMatches: topQueries,
        };
      });

      systemPrompt = `You are a content architecture analyst specializing in RAG optimization.

IMPORTANT CONTEXT:
- You are analyzing the ORIGINAL markdown document structure, NOT chunked content
- The system separately prepends "heading cascades" (parent headings) to chunks for context - this is intentional
- Do NOT flag repeated headings as issues - they are NOT repeated in the source document
- Do NOT flag short sections as "tiny chunks" - chunking is handled separately
- Focus ONLY on the source document's actual structural problems

${content ? `ORIGINAL DOCUMENT:
"""
${content.slice(0, 8000)}${content.length > 8000 ? '...[truncated]' : ''}
"""

` : ''}CHUNK CONTEXT (for understanding how content was divided):
${chunkSummaries.map(c => `
[Chunk ${c.index}] ${c.heading}
Words: ${c.wordCount} | Top matches: ${c.topMatches.join(', ') || 'none'}
Preview: "${c.preview}..."
`).join('\n')}

TARGET QUERIES:
${(queries || []).map((q: string, i: number) => `${i + 1}. ${q}`).join('\n')}

IDENTIFY THESE ISSUE TYPES (in the ORIGINAL document):

1. MISPLACED_CONTENT (high priority)
   Content that belongs in a different section based on its topic.
   Example: Pricing details appearing in the "What is X" definition section.
   Look for: Topic keywords appearing in unexpected sections.

2. REDUNDANCY (medium priority)
   Same information stated in multiple places IN THE SOURCE DOCUMENT.
   Example: The same definition written twice in different sections.
   Look for: Genuinely duplicated content, NOT heading cascades.

3. BROKEN_ATOMICITY (high priority)
   Passages that reference external context and can't stand alone.
   Example: "As mentioned above...", "This model...", "The previous section..."
   Look for: Pronouns without clear referents, relative references.

4. TOPIC_INCOHERENCE (medium priority)
   Long paragraphs covering multiple unrelated topics that should be split.
   Example: One 500-word paragraph discussing both pricing AND implementation timelines.
   Look for: Topic shifts within a single paragraph.

5. COVERAGE_GAP (high priority)
   Query topics with no substantive content in the document.
   Example: No section addresses "contract negotiation" despite it being a target query.
   Look for: Missing sections, not just low-scoring chunks.

6. ORPHANED_MENTION (low priority)
   Topics mentioned briefly but never developed.
   Example: "We also offer contingent RPO" with no further explanation.
   Look for: Concepts appearing once without context.

Be thorough but practical. Focus on issues that would meaningfully improve retrieval if fixed.`;

      userPrompt = 'Analyze the document architecture and identify structural issues that hurt retrieval performance. Remember: heading repetition in chunks is intentional (heading cascades), so do NOT flag that as an issue.';

      tools = [{
        type: "function",
        function: {
          name: "analyze_architecture",
          description: "Analyze document architecture for structural issues",
          parameters: {
            type: "object",
            properties: {
              issues: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    type: { type: "string", enum: ["MISPLACED_CONTENT", "REDUNDANCY", "BROKEN_ATOMICITY", "TOPIC_INCOHERENCE", "COVERAGE_GAP", "ORPHANED_MENTION"] },
                    severity: { type: "string", enum: ["high", "medium", "low"] },
                    chunkIndices: { type: "array", items: { type: "integer" } },
                    description: { type: "string" },
                    recommendation: { type: "string" },
                    impact: { type: "string" },
                    relatedQueries: { type: "array", items: { type: "string" } }
                  },
                  required: ["id", "type", "severity", "chunkIndices", "description", "recommendation", "impact"]
                }
              },
              summary: {
                type: "object",
                properties: {
                  totalIssues: { type: "integer" },
                  highPriority: { type: "integer" },
                  mediumPriority: { type: "integer" },
                  lowPriority: { type: "integer" },
                  architectureScore: { type: "integer", description: "0-100 score" },
                  topRecommendation: { type: "string" }
                },
                required: ["totalIssues", "highPriority", "mediumPriority", "lowPriority", "architectureScore", "topRecommendation"]
              },
              chunkTopicMap: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    chunkIndex: { type: "integer" },
                    primaryTopic: { type: "string" },
                    secondaryTopics: { type: "array", items: { type: "string" } },
                    isAtomicContent: { type: "boolean" }
                  },
                  required: ["chunkIndex", "primaryTopic", "secondaryTopics", "isAtomicContent"]
                }
              }
            },
            required: ["issues", "summary", "chunkTopicMap"]
          }
        }
      }];
      toolChoice = { type: "function", function: { name: "analyze_architecture" } };
    }

    const responseTools = (tools ?? []).map((t: any) => {
      if (t?.type === 'function' && t.function) {
        return {
          type: 'function',
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.parameters,
        };
      }
      return t;
    });

    const requiredToolName = toolChoice?.type === 'function' ? toolChoice.function?.name : undefined;
    const responseToolChoice = requiredToolName
      ? {
          type: 'allowed_tools',
          mode: 'required',
          tools: [{ type: 'function', name: requiredToolName }],
        }
      : undefined;

    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-5.2',
        input: [
          { role: 'developer', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        tools: responseTools,
        tool_choice: responseToolChoice,
        max_output_tokens: maxTokensByType[type] || 16384,
        reasoning: { effort: 'none' },
      }),
    });

    if (!response.ok) {
      if (response.status === 429) {
        return new Response(
          JSON.stringify({ error: 'Rate limit exceeded. Please try again in a moment.' }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      if (response.status === 402) {
        return new Response(
          JSON.stringify({ error: 'AI credits depleted. Please add credits to continue.' }),
          { status: 402, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      const errorText = await response.text();
      console.error('AI Gateway error:', response.status, errorText);
      return new Response(
        JSON.stringify({ error: 'AI optimization failed' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const data = await response.json();
    console.log('AI response received');

    // Extract the tool call result from Responses API format
    const output = data.output;
    const toolCall = output?.find((item: any) => item.type === 'function_call');
    if (!toolCall) {
      console.error('No tool call in response', JSON.stringify(data, null, 2));
      return new Response(
        JSON.stringify({ error: 'AI did not return structured output' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // Parse tool arguments with error handling for truncated JSON
    let result;
    try {
      result = JSON.parse(toolCall.arguments);
    } catch (parseError) {
      console.error('JSON parse error - arguments may be truncated:', parseError);
      console.error('Raw arguments (first 500 chars):', toolCall.arguments?.substring(0, 500));
      console.error('Raw arguments (last 500 chars):', toolCall.arguments?.substring(toolCall.arguments.length - 500));
      
      // Try to salvage partial data by attempting to fix common truncation issues
      let fixedJson = toolCall.arguments;
      
      // Try adding closing brackets if truncated
      const openBraces = (fixedJson.match(/\{/g) || []).length;
      const closeBraces = (fixedJson.match(/\}/g) || []).length;
      const openBrackets = (fixedJson.match(/\[/g) || []).length;
      const closeBrackets = (fixedJson.match(/\]/g) || []).length;
      
      // Add missing closing characters
      fixedJson += '}]}}'.repeat(Math.max(0, openBraces - closeBraces));
      fixedJson = fixedJson.replace(/}+$/, '}]}'.repeat(Math.max(0, openBrackets - closeBrackets)) + '}');
      
      try {
        result = JSON.parse(fixedJson);
        console.log('Successfully recovered partial JSON');
      } catch {
        return new Response(
          JSON.stringify({ 
            error: 'AI response was truncated. Please try again with shorter content or fewer queries.',
            details: 'The AI generated a response that exceeded output limits.'
          }),
          { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
    }
    
    console.log(`${type} completed successfully`);

    // For generateContentBrief, add targetQuery to the result
    if (type === 'generateContentBrief') {
      return new Response(
        JSON.stringify({ 
          result: {
            targetQuery: query,  // Use already-parsed query variable
            ...result
          }
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // For generate_gap_brief, add metadata to the result
    if (type === 'generate_gap_brief') {
      return new Response(
        JSON.stringify({ 
          success: true,
          gapQuery,
          primaryQuery,
          brief: result,
          timestamp: new Date().toISOString(),
        }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({ result }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );

  } catch (error) {
    console.error('Error in optimize-content:', error);
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : 'Optimization failed' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
