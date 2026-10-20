# Marketplace API Reference

Unified marketplace for discovering providers, programs, and products on the LONGENY platform. All requests go through the Gateway at `http://localhost:4001`.

Public endpoints require no authentication. Saved items and recommendations require a valid Bearer token.

---

## Response Envelope

```json
{
  "success": true | false,
  "data": { ... },
  "error": { "code": "ERROR_CODE", "message": "Human readable" },
  "meta": { "timestamp": "2026-05-01T10:00:00.000Z" }
}
```

Paginated responses include a `pagination` object inside `data`:

```json
{
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 148,
    "totalPages": 8
  }
}
```

---

## Sort Options

The following values are accepted by the `sortBy` query parameter where supported:

| Value | Description |
|-------|-------------|
| `relevance` | Default — text match score |
| `rating` | Average rating descending |
| `price_asc` | Price ascending |
| `price_desc` | Price descending |
| `newest` | Most recently listed |
| `popularity` | View count + booking count descending |

---

## Public Endpoints (no auth required)

---

### GET /api/v1/marketplace/search

Unified search across providers, programs, and products in a single call.

**Query params:**

| Param | Type | Description |
|-------|------|-------------|
| `q` | string | Full-text search query |
| `category` | string | Category slug (e.g., `nutrition`, `mental-health`) |
| `subcategory` | string | Subcategory slug |
| `entityType` | string | `provider`, `program`, or `product` |
| `minPrice` | number | Minimum price (INR) |
| `maxPrice` | number | Maximum price (INR) |
| `offersVirtual` | boolean | `true` to filter to virtual-only |
| `offersInPerson` | boolean | `true` to filter to in-person-only |
| `city` | string | City name |
| `state` | string | State name |
| `minRating` | number | Minimum average rating (0–5) |
| `sortBy` | string | See Sort Options above (default: `relevance`) |
| `page` | number | Page number (default: 1) |
| `limit` | number | Results per page (default: 20, max: 50) |

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "results": [
      {
        "entityType": "provider",
        "id": "ee321d97-46ad-4ac2-8b74-02c69d947a99",
        "slug": "dr-arjun-mehta",
        "title": "Dr. Arjun Mehta",
        "subtitle": "General Medicine · Mumbai",
        "description": "General physician specializing in diabetes and lifestyle diseases.",
        "imageUrl": "https://longeny-docs.s3.amazonaws.com/providers/.../profile_photo_url.jpg",
        "price": 500,
        "currency": "INR",
        "rating": 4.8,
        "reviewCount": 32,
        "offersVirtual": true,
        "offersInPerson": true,
        "category": "general-medicine",
        "tags": ["diabetes", "hypertension", "lifestyle"]
      },
      {
        "entityType": "program",
        "id": "prog-001",
        "slug": "diabetes-reversal-12-week",
        "title": "12-Week Diabetes Reversal Program",
        "subtitle": "Nutrition + Lifestyle",
        "description": "Structured program combining diet, exercise, and coaching.",
        "imageUrl": "https://longeny-docs.s3.amazonaws.com/programs/.../cover.jpg",
        "price": 12000,
        "currency": "INR",
        "rating": 4.6,
        "reviewCount": 18,
        "offersVirtual": true,
        "offersInPerson": false,
        "category": "nutrition",
        "tags": ["diabetes", "diet", "weight-loss"]
      }
    ],
    "pagination": {
      "page": 1,
      "limit": 20,
      "total": 2,
      "totalPages": 1
    }
  }
}
```

---

### GET /api/v1/marketplace/search/suggestions

Autocomplete suggestions for the search bar. Returns lightweight matches — use this for real-time input, not full results.

**Query params:**

| Param | Type | Description |
|-------|------|-------------|
| `q` | string | Partial search string (min 2 characters) |

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "suggestions": [
      { "text": "Diabetes Reversal", "type": "tag" },
      { "text": "Dr. Arjun Mehta", "type": "provider" },
      { "text": "Nutrition", "type": "category" }
    ]
  }
}
```

---

### GET /api/v1/marketplace/featured

Curated featured listings — editorially selected or algorithmically promoted. Returns a mix of providers, programs, and products.

**Query params:** `page`, `limit` (optional)

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "entityType": "provider",
        "id": "ee321d97-46ad-4ac2-8b74-02c69d947a99",
        "slug": "dr-arjun-mehta",
        "title": "Dr. Arjun Mehta",
        "subtitle": "General Medicine",
        "imageUrl": "https://longeny-docs.s3.amazonaws.com/...",
        "price": 500,
        "currency": "INR",
        "rating": 4.8,
        "reviewCount": 32,
        "featuredBadge": "Top Rated"
      }
    ],
    "pagination": { "page": 1, "limit": 10, "total": 6, "totalPages": 1 }
  }
}
```

---

### GET /api/v1/marketplace/trending

Trending listings ranked by a combination of views, bookings, and saves in the last 7 days.

**Query params:** `page`, `limit`, `category` (optional)

**Success — 200:** Same shape as `/featured` — `items[]` with `entityType`, id, slug, title, price, rating, and a `trendScore` field.

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "entityType": "program",
        "id": "prog-001",
        "slug": "diabetes-reversal-12-week",
        "title": "12-Week Diabetes Reversal Program",
        "price": 12000,
        "currency": "INR",
        "rating": 4.6,
        "reviewCount": 18,
        "trendScore": 94
      }
    ],
    "pagination": { "page": 1, "limit": 10, "total": 1, "totalPages": 1 }
  }
}
```

---

### GET /api/v1/marketplace/providers

Search and filter providers only.

**Query params:** All params from `/search` apply. `entityType` is fixed to `provider` and can be omitted.

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "providers": [
      {
        "id": "ee321d97-46ad-4ac2-8b74-02c69d947a99",
        "slug": "dr-arjun-mehta",
        "displayName": "Dr. Arjun Mehta",
        "headline": "Your trusted physician for chronic disease management",
        "shortBio": "General physician specializing in diabetes and lifestyle diseases.",
        "profilePhotoUrl": "https://longeny-docs.s3.amazonaws.com/...",
        "category": "general-medicine",
        "specialties": ["Diabetes", "Hypertension"],
        "consultationFee": 500,
        "currency": "INR",
        "offersVirtual": true,
        "offersInPerson": true,
        "city": "Mumbai",
        "state": "Maharashtra",
        "averageRating": 4.8,
        "totalReviews": 32,
        "isAcceptingClients": true
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
  }
}
```

---

### GET /api/v1/marketplace/providers/:slug

Full public profile for a single provider by their URL slug.

**Path param:** `slug` — e.g., `dr-arjun-mehta`

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "id": "ee321d97-46ad-4ac2-8b74-02c69d947a99",
    "slug": "dr-arjun-mehta",
    "displayName": "Dr. Arjun Mehta",
    "headline": "Your trusted physician for chronic disease management",
    "shortBio": "General physician specializing in diabetes and lifestyle diseases.",
    "longBio": "Dr. Arjun Mehta is a Mumbai-based general physician with 14 years...",
    "profilePhotoUrl": "https://longeny-docs.s3.amazonaws.com/...",
    "introVideoUrl": null,
    "category": "general-medicine",
    "specialties": ["Diabetes", "Hypertension", "Thyroid"],
    "languages": ["English", "Hindi"],
    "consultationFee": 500,
    "followupFee": 300,
    "currency": "INR",
    "sessionDurationMinutes": 30,
    "offersVirtual": true,
    "offersInPerson": true,
    "city": "Mumbai",
    "state": "Maharashtra",
    "averageRating": 4.8,
    "totalReviews": 32,
    "isAcceptingClients": true,
    "credentials": {
      "degree": "MBBS",
      "university": "Mumbai University",
      "yearsOfExperience": 14,
      "registrationNumber": "MH-2010-12345"
    },
    "awards": [
      { "title": "Best Physician 2023", "issuer": "Mumbai Medical Association" }
    ],
    "programs": [],
    "products": []
  }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 404 | `NOT_FOUND` | No provider with that slug |

---

### GET /api/v1/marketplace/programs

Search programs only.

**Query params:** `q`, `category`, `subcategory`, `minPrice`, `maxPrice`, `offersVirtual`, `offersInPerson`, `minRating`, `sortBy`, `page`, `limit`

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "programs": [
      {
        "id": "prog-001",
        "slug": "diabetes-reversal-12-week",
        "title": "12-Week Diabetes Reversal Program",
        "description": "Structured program combining diet, exercise, and coaching.",
        "coverImageUrl": "https://longeny-docs.s3.amazonaws.com/...",
        "price": 12000,
        "currency": "INR",
        "durationWeeks": 12,
        "offersVirtual": true,
        "offersInPerson": false,
        "category": "nutrition",
        "provider": {
          "id": "ee321d97-...",
          "displayName": "Dr. Arjun Mehta",
          "slug": "dr-arjun-mehta"
        },
        "averageRating": 4.6,
        "totalReviews": 18
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
  }
}
```

---

### GET /api/v1/marketplace/programs/:id

Full detail for a single program.

**Path param:** `id` — program UUID

**Success — 200:** Full program object including curriculum, session breakdown, outcomes, and associated provider profile summary.

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 404 | `NOT_FOUND` | No program with that ID |

---

### GET /api/v1/marketplace/products

Search products only.

**Query params:** `q`, `category`, `subcategory`, `minPrice`, `maxPrice`, `minRating`, `sortBy`, `page`, `limit`

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "products": [
      {
        "id": "prod-001",
        "slug": "gut-health-starter-kit",
        "title": "Gut Health Starter Kit",
        "description": "Evidence-based supplement bundle for gut restoration.",
        "coverImageUrl": "https://longeny-docs.s3.amazonaws.com/...",
        "price": 2500,
        "currency": "INR",
        "category": "supplements",
        "provider": {
          "id": "ee321d97-...",
          "displayName": "Dr. Arjun Mehta",
          "slug": "dr-arjun-mehta"
        },
        "averageRating": 4.4,
        "totalReviews": 9,
        "inStock": true
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
  }
}
```

---

### GET /api/v1/marketplace/products/:id

Full detail for a single product.

**Path param:** `id` — product UUID

**Success — 200:** Full product object including ingredients, usage instructions, and provider summary.

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 404 | `NOT_FOUND` | No product with that ID |

---

### GET /api/v1/marketplace/categories

List all top-level categories with their children. Use this to build navigation menus and filter UIs.

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "categories": [
      {
        "id": "cat-001",
        "slug": "nutrition",
        "name": "Nutrition",
        "description": "Diet plans, nutritionists, and food-based programs.",
        "iconUrl": "https://longeny-docs.s3.amazonaws.com/icons/nutrition.svg",
        "providerCount": 14,
        "children": [
          {
            "id": "cat-002",
            "slug": "weight-management",
            "name": "Weight Management",
            "providerCount": 8
          },
          {
            "id": "cat-003",
            "slug": "sports-nutrition",
            "name": "Sports Nutrition",
            "providerCount": 6
          }
        ]
      },
      {
        "id": "cat-004",
        "slug": "mental-health",
        "name": "Mental Health",
        "description": "Therapy, counselling, and stress management.",
        "iconUrl": "https://longeny-docs.s3.amazonaws.com/icons/mental-health.svg",
        "providerCount": 9,
        "children": []
      }
    ]
  }
}
```

---

### GET /api/v1/marketplace/categories/:slug

Category detail including top providers listed under that category.

**Path param:** `slug` — category slug (e.g., `nutrition`)

**Query params:** `page`, `limit` for the providers list

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "category": {
      "id": "cat-001",
      "slug": "nutrition",
      "name": "Nutrition",
      "description": "Diet plans, nutritionists, and food-based programs.",
      "iconUrl": "https://longeny-docs.s3.amazonaws.com/icons/nutrition.svg",
      "children": [
        { "id": "cat-002", "slug": "weight-management", "name": "Weight Management" }
      ]
    },
    "providers": [
      {
        "id": "ee321d97-...",
        "slug": "dr-arjun-mehta",
        "displayName": "Dr. Arjun Mehta",
        "consultationFee": 500,
        "currency": "INR",
        "averageRating": 4.8,
        "totalReviews": 32
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
  }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 404 | `NOT_FOUND` | No category with that slug |

---

### GET /api/v1/marketplace/facets

Dynamic counts for filter UI components. Call this when building filter panels to show accurate item counts for each filter option.

**Query params:** Same filter params as `/search` — facet counts reflect the current filter state.

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "categories": [
      { "slug": "nutrition", "name": "Nutrition", "count": 14 },
      { "slug": "mental-health", "name": "Mental Health", "count": 9 },
      { "slug": "general-medicine", "name": "General Medicine", "count": 7 }
    ],
    "entityTypes": [
      { "type": "provider", "count": 22 },
      { "type": "program", "count": 8 },
      { "type": "product", "count": 5 }
    ],
    "priceRange": {
      "min": 200,
      "max": 25000
    },
    "ratingDistribution": [
      { "rating": 5, "count": 12 },
      { "rating": 4, "count": 16 },
      { "rating": 3, "count": 4 },
      { "rating": 2, "count": 1 },
      { "rating": 1, "count": 0 }
    ]
  }
}
```

---

## Auth-Required Endpoints

All require `Authorization: Bearer <accessToken>`.

---

### GET /api/v1/marketplace/recommendations

Personalized recommendations based on the authenticated user's health profile, preferences, and activity.

**Auth:** Bearer

**Query params:** `page`, `limit` (optional)

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "entityType": "provider",
        "id": "ee321d97-...",
        "slug": "dr-arjun-mehta",
        "title": "Dr. Arjun Mehta",
        "subtitle": "General Medicine",
        "imageUrl": "https://longeny-docs.s3.amazonaws.com/...",
        "price": 500,
        "currency": "INR",
        "rating": 4.8,
        "reviewCount": 32,
        "recommendationReason": "Matches your diabetes management goal"
      }
    ],
    "pagination": { "page": 1, "limit": 10, "total": 5, "totalPages": 1 }
  }
}
```

If the user has no health profile or activity yet, returns a generic curated list (same as `/featured`).

---

### POST /api/v1/marketplace/saved

Save a marketplace item to the user's saved list.

**Auth:** Bearer

**Request body:**

```json
{
  "entityType": "provider",
  "entityId": "ee321d97-46ad-4ac2-8b74-02c69d947a99"
}
```

`entityType` must be one of: `provider`, `program`, `product`

**Success — 201:**

```json
{
  "success": true,
  "data": {
    "id": "saved-001",
    "entityType": "provider",
    "entityId": "ee321d97-46ad-4ac2-8b74-02c69d947a99",
    "savedAt": "2026-05-10T09:00:00.000Z"
  }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 400 | `VALIDATION_ERROR` | Invalid `entityType` or missing `entityId` |
| 409 | `CONFLICT` | Item already saved by this user |

---

### GET /api/v1/marketplace/saved

List all items saved by the authenticated user.

**Auth:** Bearer

**Query params:** `page`, `limit`, `entityType` (optional filter)

**Success — 200:**

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": "saved-001",
        "entityType": "provider",
        "entityId": "ee321d97-46ad-4ac2-8b74-02c69d947a99",
        "savedAt": "2026-05-10T09:00:00.000Z",
        "entity": {
          "slug": "dr-arjun-mehta",
          "title": "Dr. Arjun Mehta",
          "subtitle": "General Medicine",
          "imageUrl": "https://longeny-docs.s3.amazonaws.com/...",
          "price": 500,
          "currency": "INR",
          "rating": 4.8
        }
      }
    ],
    "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
  }
}
```

---

### DELETE /api/v1/marketplace/saved/:id

Remove a saved item. `id` is the saved-record ID returned by `POST /saved` or `GET /saved`.

**Auth:** Bearer

**Path param:** `id` — saved record ID (e.g., `saved-001`)

**Success — 200:**

```json
{
  "success": true,
  "data": { "id": "saved-001", "deleted": true }
}
```

**Errors:**

| Status | Code | Reason |
|--------|------|--------|
| 404 | `NOT_FOUND` | No saved item with that ID belonging to this user |

---

## Common Error Codes

| Status | Code | Meaning |
|--------|------|---------|
| 400 | `VALIDATION_ERROR` | Query param or body failed validation |
| 401 | `UNAUTHORIZED` | Missing or invalid Bearer token |
| 404 | `NOT_FOUND` | Resource does not exist |
| 409 | `CONFLICT` | Business rule violation (e.g., already saved) |
| 500 | `INTERNAL_ERROR` | Unexpected server error |
